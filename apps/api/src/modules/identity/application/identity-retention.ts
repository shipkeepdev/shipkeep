import { Inject, Injectable, Logger } from '@nestjs/common';
import { SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { identityEvent } from '../domain/identity-events';
import { retentionLimits } from '../domain/identity-retention';

export const IDENTITY_RETENTION_STORE = Symbol('IdentityRetentionStore');

export interface IdentityRetentionStore {
  transaction<T>(operation: () => Promise<T>): Promise<T>;
  /** Deletes at most `limit` sessions that ended before the limits; answers how many. */
  deleteEndedSessions(endedBefore: Date, lastSeenBefore: Date, limit: number): Promise<number>;
  /** Deletes at most `limit` verification and reset links that expired before; how many. */
  deleteExpiredLinks(expiredBefore: Date, limit: number): Promise<number>;
  /** Accounts created before, never confirmed, and that no link can still confirm at `now`. */
  unconfirmedAccounts(createdBefore: Date, now: Date, limit: number): Promise<string[]>;
  /** Deletes one of them, unless it changed since: false when it is not one any more. */
  deleteUnconfirmedAccount(id: string, createdBefore: Date, now: Date): Promise<boolean>;
}

/** Rows deleted by one statement: a first run on an old installation holds no long lock. */
const BATCH = 1000;

export interface IdentityRetentionRun {
  readonly sessions: number;
  readonly links: number;
  readonly accounts: number;
  readonly failed: number;
}

/**
 * Deletes the identity records that serve nothing any more (ADR 0037, section 3): sessions that
 * ended, links that expired, and sign-ups nobody confirmed. The account of such a sign-up never
 * signed in and belongs to no organization, so nothing else goes with it. Its deletion is audited
 * with its former id and nothing else; ended sessions and expired links are only counted, since
 * their own end was audited or came by itself.
 */
@Injectable()
export class IdentityRetention {
  private readonly logger = new Logger(IdentityRetention.name);

  constructor(
    @Inject(IDENTITY_RETENTION_STORE) private readonly store: IdentityRetentionStore,
    private readonly events: DomainEventBus,
  ) {}

  async run(now = new Date()): Promise<IdentityRetentionRun> {
    const limits = retentionLimits(now);
    const sessions = await inBatches((limit) =>
      this.store.deleteEndedSessions(
        limits.sessionsEndedBefore,
        limits.sessionsLastSeenBefore,
        limit,
      ),
    );
    const links = await inBatches((limit) =>
      this.store.deleteExpiredLinks(limits.linksExpiredBefore, limit),
    );
    return { sessions, links, ...(await this.accounts(limits.accountsCreatedBefore, now)) };
  }

  /** One transaction each: an account that cannot go never keeps the others. */
  private async accounts(
    createdBefore: Date,
    now: Date,
  ): Promise<Pick<IdentityRetentionRun, 'accounts' | 'failed'>> {
    let accounts = 0;
    let failed = 0;
    for (const id of await this.store.unconfirmedAccounts(createdBefore, now, BATCH)) {
      try {
        const deleted = await this.store.transaction(async () => {
          if (!(await this.store.deleteUnconfirmedAccount(id, createdBefore, now))) return false;
          await this.events.publish([identityEvent('sign_up_expired', id, SYSTEM_ACTOR, now)]);
          return true;
        });
        if (deleted) accounts++;
      } catch {
        // The driver's error may carry bound data: never logged. The next run tries again.
        failed++;
        this.logger.warn('deletion of an unconfirmed account failed');
      }
    }
    return { accounts, failed };
  }
}

async function inBatches(deleteSome: (limit: number) => Promise<number>): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = await deleteSome(BATCH);
    total += deleted;
    if (deleted < BATCH) return total;
  }
}
