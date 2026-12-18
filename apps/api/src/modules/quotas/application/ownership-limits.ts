import { Inject, Injectable } from '@nestjs/common';
import { type Actor, createEvent, isTenantId, NotFoundError } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { clientNetwork } from '../../identity/domain/client-network';
import {
  type Limit,
  ownedLimitValue,
  QuotaExceededError,
  QuotaRateLimitedError,
  reached,
  remaining,
} from '../domain/quota';

import {
  ACCOUNT_LIMIT_STORE,
  type AccountLimitStore,
  QUOTA_DEFAULTS,
  QUOTA_TRANSACTION,
  QUOTA_WINDOWS,
  type QuotaDefaults,
  type QuotaTransaction,
  type QuotaWindows,
} from './ports';

const DAY_MS = 24 * 3_600_000;

/** A count read before the organization's scope, judged once the change is authorized. */
export interface OwnershipCheck {
  /** Throws `quota_exceeded` (`organizations_owned`) when the account cannot own one more. */
  assert(): void;
}

/**
 * The abuse limits of ADR 0037, section 7: the organizations an account may own, and the new
 * organizations one client network may create in a day. Both are unlimited when unset.
 */
@Injectable()
export class OwnershipLimits {
  constructor(
    @Inject(QUOTA_DEFAULTS) private readonly defaults: QuotaDefaults,
    @Inject(ACCOUNT_LIMIT_STORE) private readonly accounts: AccountLimitStore,
    @Inject(QUOTA_WINDOWS) private readonly windows: QuotaWindows,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
    private readonly events: DomainEventBus,
  ) {}

  /** The account's limit: its own, or the installation's. */
  async limit(userId: string): Promise<Limit> {
    return (await this.accounts.override(userId)) ?? this.defaults.ownedOrganizations;
  }

  /**
   * Reads whether the account can own one more organization, `except` left out (the one it may
   * already own). Run in the transaction that holds the account's lock (its user row), before any
   * tenant scope: every way to gain ownership (creating an organization, being made an owner,
   * receiving a transfer) takes that lock first, so two of them cannot both pass the limit. The
   * caller asserts once the change is authorized, so a refusal never answers a request that would
   * have been refused anyway.
   */
  async check(userId: string, except?: string): Promise<OwnershipCheck> {
    const limit = await this.limit(userId);
    if (limit === null) return { assert: () => undefined };
    const owned = await this.transaction.runAccountDiscovery(userId, () =>
      this.accounts.ownedOrganizations(userId, except),
    );
    return {
      assert: () => {
        if (reached(owned, limit))
          throw new QuotaExceededError('organizations_owned', limit, owned, { accountId: userId });
      },
    };
  }

  /**
   * Counts a new organization against its creator's client network (an IPv4 address or an IPv6
   * /64) for a day from the network's first one, in the creation's transaction: a creation that
   * fails counts nothing. Past the limit, `429 rate_limited` with when to try again.
   */
  async countCreation(userId: string, ip: string, now: Date): Promise<void> {
    const limit = this.defaults.organizationsPerNetworkPerDay;
    if (limit === null) return;
    const claim = await this.windows.claim(
      `organizations-per-network:${clientNetwork(ip)}`,
      limit,
      new Date(now.getTime() + DAY_MS),
      now,
    );
    if (!claim.allowed)
      throw new QuotaRateLimitedError(
        'organizations_per_network',
        limit,
        (claim.windowEndsAt.getTime() - now.getTime()) / 1000,
        { accountId: userId },
      );
  }

  /** Under the account's own lock: what it owns, its limit and what it may still create. */
  async allowance(
    userId: string,
  ): Promise<{ owned: number; limit: Limit; remaining: number | null }> {
    const limit = await this.limit(userId);
    const owned = await this.transaction.runAccountDiscovery(userId, () =>
      this.accounts.ownedOrganizations(userId),
    );
    return { owned, limit, remaining: remaining(owned, limit) };
  }

  /**
   * Sets the account's own limit, or gives it the installation's again with `default` (ADR 0037,
   * section 5: `node main.js account limit --email <address> --organizations <n|default>`).
   * Audited as `identity.organization_limit_changed` with the actor given, the operator's; a
   * failed audit changes nothing. Organizations it owns beyond a lowered limit stay its own.
   */
  async setOverride(
    userId: string,
    value: unknown,
    actor: Actor,
    now = new Date(),
  ): Promise<{ override: number | null; previous: number | null; limit: Limit }> {
    if (!isTenantId(userId)) throw new NotFoundError('account');
    const override = ownedLimitValue(value);
    return this.transaction.run(async () => {
      const previous = await this.accounts.setOverride(userId, override, now);
      await this.events.publish([
        createEvent({
          type: 'identity.organization_limit_changed',
          occurredAt: now,
          actor,
          target: { type: 'user', id: userId },
          payload: { override, previous },
        }),
      ]);
      return { override, previous, limit: override ?? this.defaults.ownedOrganizations };
    });
  }
}
