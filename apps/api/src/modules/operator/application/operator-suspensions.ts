import { Inject, Injectable } from '@nestjs/common';
import {
  accountStatusAfterSuspension,
  accountStatusAfterUnsuspension,
  createEvent,
  type DomainEvent,
  isOrganizationSuspended,
  NotFoundError,
  OPERATOR_ACTOR,
  organizationSuspensionAfterSuspension,
  organizationSuspensionAfterUnsuspension,
  type SuspensionReason,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  OPERATOR_NOTICES,
  type OperatorNotice,
  type OperatorNotices,
} from '../../identity/application/identity-ports';
import { normalizeEmail } from '../../identity/domain/identity-policy';

import { OPERATOR_STORE, type OperatorStore } from './ports';

/** Organizations one suspension notice lists at most (a slug is at most 40 characters). */
export const NOTICE_ORGANIZATIONS = 50;

export interface SuspendedOrganization {
  readonly id: string;
  readonly slug: string;
}
export interface UnsuspendedOrganization extends SuspendedOrganization {
  /** Still suspended, on its own or with its owner's account. */
  readonly suspended: boolean;
}

/**
 * The operator's suspensions (ADR 0037, sections 5 and 7), run from the control plane's command
 * line, which no route reaches. Each command is one transaction with its audit, by the actor
 * `operator`: a failed audit changes nothing. A suspension stops nothing that runs and removes
 * nothing; its end puts back what it held.
 */
@Injectable()
export class OperatorSuspensions {
  constructor(
    @Inject(OPERATOR_STORE) private readonly store: OperatorStore,
    @Inject(OPERATOR_NOTICES) private readonly notices: OperatorNotices,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Suspends an account: its sessions and API tokens are refused until it ends. The organizations
   * it alone owns are suspended with it, or their project tokens would keep acting for it.
   */
  async suspendAccount(
    emailInput: string,
    reason: SuspensionReason,
    now = new Date(),
  ): Promise<{ email: string; organizations: SuspendedOrganization[] }> {
    const email = normalizeEmail(emailInput);
    return this.store.transaction(async () => {
      const account = await this.store.lockAccount(email);
      if (!account) throw new NotFoundError('Account');
      const status = accountStatusAfterSuspension(account.status);
      await this.store.setAccountStatus(account.id, { status, reason, at: now });
      const organizations: SuspendedOrganization[] = [];
      for (const id of await this.store.organizationsOwnedAlone(account.id)) {
        const suspended = await this.store.inOrganization(id, async () => {
          const organization = await this.store.lockOrganization(id);
          // Read again under its lock: an owner added since is no longer that account's alone.
          if (organization?.owners.length !== 1 || organization.owners[0] !== account.id)
            return undefined;
          await this.store.setSuspendedWith(id, account.id);
          await this.events.publish([
            organizationEvent('organization.suspended', id, now, { reason, account: account.id }),
          ]);
          return { id, slug: organization.slug };
        });
        if (suspended) organizations.push(suspended);
      }
      await this.events.publish([
        accountEvent('identity.suspended', account.id, now, {
          reason,
          organizations: organizations.map((organization) => organization.id),
        }),
      ]);
      // One notice per bounded list of organizations: each job stays well below the mail
      // queue's bound on its size, however many the account alone owned; one with none at all
      // gets its notice too.
      const slugs = organizations.map((organization) => organization.slug);
      for (let start = 0; start === 0 || start < slugs.length; start += NOTICE_ORGANIZATIONS)
        await this.notify([account.email], {
          kind: 'account_suspended',
          reason,
          organizations: slugs.slice(start, start + NOTICE_ORGANIZATIONS),
        });
      return { email: account.email, organizations };
    });
  }

  /**
   * Ends an account's suspension: its sessions and API tokens work again, its security version
   * untouched. The organizations suspended with it are unsuspended, unless suspended on their own.
   */
  async unsuspendAccount(
    emailInput: string,
    now = new Date(),
  ): Promise<{ email: string; organizations: UnsuspendedOrganization[] }> {
    const email = normalizeEmail(emailInput);
    return this.store.transaction(async () => {
      const account = await this.store.lockAccount(email);
      if (!account) throw new NotFoundError('Account');
      const status = accountStatusAfterUnsuspension(account.status, account.verified);
      await this.store.setAccountStatus(account.id, { status, reason: null, at: null });
      const organizations: UnsuspendedOrganization[] = [];
      for (const id of await this.store.organizationsSuspendedWith(account.id)) {
        const unsuspended = await this.store.inOrganization(id, async () => {
          const organization = await this.store.lockOrganization(id);
          if (!organization) return undefined;
          await this.store.setSuspendedWith(id, null);
          const suspended = organization.suspension.reason !== null;
          await this.events.publish([
            organizationEvent('organization.unsuspended', id, now, {
              account: account.id,
              suspended,
            }),
          ]);
          return { id, slug: organization.slug, suspended };
        });
        if (unsuspended) organizations.push(unsuspended);
      }
      await this.events.publish([
        accountEvent('identity.unsuspended', account.id, now, {
          organizations: organizations.map((organization) => organization.id),
        }),
      ]);
      await this.notify([account.email], { kind: 'account_unsuspended' });
      return { email: account.email, organizations };
    });
  }

  /**
   * Suspends an organization on its own: its members may still sign in, read, export and delete
   * it, and nothing else; its queued deployments are cancelled; nothing that runs is stopped.
   */
  async suspendOrganization(
    organizationId: string,
    reason: SuspensionReason,
    now = new Date(),
  ): Promise<SuspendedOrganization> {
    return this.store.transaction(() =>
      this.store.inOrganization(organizationId, async () => {
        const organization = await this.store.lockOrganization(organizationId);
        if (!organization) throw new NotFoundError('Organization');
        organizationSuspensionAfterSuspension(organization.suspension, reason);
        await this.store.setOwnSuspension(organizationId, reason, now);
        await this.events.publish([
          organizationEvent('organization.suspended', organizationId, now, {
            reason,
            account: null,
          }),
        ]);
        await this.notify(await this.store.ownerEmails(organizationId), {
          kind: 'organization_suspended',
          reason,
          organization: organization.slug,
        });
        return { id: organizationId, slug: organization.slug };
      }),
    );
  }

  /**
   * Ends an organization's own suspension. One that came with its owner's account holds until that
   * account's suspension ends.
   */
  async unsuspendOrganization(
    organizationId: string,
    now = new Date(),
  ): Promise<UnsuspendedOrganization> {
    return this.store.transaction(() =>
      this.store.inOrganization(organizationId, async () => {
        const organization = await this.store.lockOrganization(organizationId);
        if (!organization) throw new NotFoundError('Organization');
        const suspended = isOrganizationSuspended(
          organizationSuspensionAfterUnsuspension(organization.suspension),
        );
        await this.store.setOwnSuspension(organizationId, null, null);
        await this.events.publish([
          organizationEvent('organization.unsuspended', organizationId, now, {
            account: null,
            suspended,
          }),
        ]);
        if (!suspended)
          await this.notify(await this.store.ownerEmails(organizationId), {
            kind: 'organization_unsuspended',
            organization: organization.slug,
          });
        return { id: organizationId, slug: organization.slug, suspended };
      }),
    );
  }

  /** With SMTP, a notice to each address, enqueued in the transaction of the change. */
  private async notify(emails: readonly string[], notice: OperatorNotice): Promise<void> {
    if (!this.notices.enabled) return;
    for (const email of emails) await this.notices.notify(email, notice);
  }
}

function organizationEvent(
  type: 'organization.suspended' | 'organization.unsuspended',
  organizationId: string,
  occurredAt: Date,
  payload: Record<string, unknown>,
): DomainEvent {
  return createEvent({
    type,
    organizationId,
    actor: OPERATOR_ACTOR,
    target: { type: 'organization', id: organizationId },
    payload,
    occurredAt,
  });
}

/** An account's own event: no organization, read through `audit system`. */
function accountEvent(
  type: 'identity.suspended' | 'identity.unsuspended',
  accountId: string,
  occurredAt: Date,
  payload: Record<string, unknown>,
): DomainEvent {
  return createEvent({
    type,
    actor: OPERATOR_ACTOR,
    target: { type: 'user', id: accountId },
    payload,
    occurredAt,
  });
}
