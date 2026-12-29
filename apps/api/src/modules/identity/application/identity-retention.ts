import { Inject, Injectable, Logger } from '@nestjs/common';
import { SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { identityEvent, identityRecordsDeleted } from '../domain/identity-events';
import { retentionLimits } from '../domain/identity-retention';

export const IDENTITY_RETENTION_STORE = Symbol('IdentityRetentionStore');

export interface IdentityRetentionStore {
  transaction<T>(operation: () => Promise<T>): Promise<T>;
  /** Deletes at most `limit` sessions that ended before the limits; answers how many. */
  deleteEndedSessions(endedBefore: Date, lastSeenBefore: Date, limit: number): Promise<number>;
  /** Deletes at most `limit` verification and reset links that expired before; how many. */
  deleteExpiredLinks(expiredBefore: Date, limit: number): Promise<number>;
  /**
   * Accounts created before, never confirmed, and that no link can still confirm at `now`: at most
   * `limit`, by id, from the one after `after`.
   */
  unconfirmedAccounts(
    createdBefore: Date,
    now: Date,
    after: string | null,
    limit: number,
  ): Promise<string[]>;
  /** Deletes one of them, unless it changed since: false when it is not one any more. */
  deleteUnconfirmedAccount(id: string, createdBefore: Date, now: Date): Promise<boolean>;
}

/** Rows read or deleted at once: a first run on an old installation holds no long lock. */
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
 * with its former id and nothing else, and each batch of sessions or links with its count.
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
    const sessions = await this.inBatches('ended_sessions', now, (limit) =>
      this.store.deleteEndedSessions(
        limits.sessionsEndedBefore,
        limits.sessionsLastSeenBefore,
        limit,
      ),
    );
    const links = await this.inBatches('expired_links', now, (limit) =>
      this.store.deleteExpiredLinks(limits.linksExpiredBefore, limit),
    );
    return { sessions, links, ...(await this.accounts(limits.accountsCreatedBefore, now)) };
  }

  /** One transaction each, its audit event inside: what a later batch meets changes neither. */
  private async inBatches(
    records: Parameters<typeof identityRecordsDeleted>[0],
    now: Date,
    deleteSome: (limit: number) => Promise<number>,
  ): Promise<number> {
    let total = 0;
    for (;;) {
      const deleted = await this.store.transaction(async () => {
        const count = await deleteSome(BATCH);
        if (count > 0) await this.events.publish([identityRecordsDeleted(records, count, now)]);
        return count;
      });
      total += deleted;
      if (deleted < BATCH) return total;
    }
  }

  /** One transaction each: an account that cannot go never keeps the others. */
  private async accounts(
    createdBefore: Date,
    now: Date,
  ): Promise<Pick<IdentityRetentionRun, 'accounts' | 'failed'>> {
    let accounts = 0;
    let failed = 0;
    let after: string | null = null;
    for (;;) {
      const ids: string[] = await this.store.unconfirmedAccounts(createdBefore, now, after, BATCH);
      for (const id of ids) {
        try {
          if (await this.deleteAccount(id, createdBefore, now)) accounts++;
        } catch {
          // The driver's error may carry bound data: never logged. The next run tries again.
          failed++;
        }
      }
      after = ids.at(-1) ?? null;
      if (after !== null && ids.length === BATCH) continue;
      if (failed > 0) this.logger.warn({ failed }, 'unconfirmed accounts could not be deleted');
      return { accounts, failed };
    }
  }

  private deleteAccount(id: string, createdBefore: Date, now: Date): Promise<boolean> {
    return this.store.transaction(async () => {
      if (!(await this.store.deleteUnconfirmedAccount(id, createdBefore, now))) return false;
      await this.events.publish([identityEvent('sign_up_expired', id, SYSTEM_ACTOR, now)]);
      return true;
    });
  }
}
