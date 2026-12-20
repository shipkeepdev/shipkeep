import { createHash } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';

import { ExternalOperations } from '../../operations/application/external-operations';

import { OrganizationDeletion } from './organization-deletion';
import { PURGE_STEPS } from './organization-purge-steps';
import { PURGE_STORE, type PurgeStore } from './ports';

/** Purges handled per run, of each kind; the next run takes the rest. */
const BATCH = 100;

export interface PurgeRun {
  readonly purged: number;
  readonly waiting: number;
  readonly failed: number;
}

/**
 * Runs the purges that are due (ADR 0037, section 8): at start, then periodically. A database
 * restored from an archive taken during a grace period holds the `deleting` state again, and the
 * first run after the restore purges it again: erased data never comes back. Each purge ends in
 * one call of the purge function, which checks for itself that it is due.
 *
 * Organizations go first, so that an account that alone owned one being deleted follows in the
 * same run. Each is claimed first, so that nobody cancels it any more. Its steps outside PostgreSQL run
 * next, each a durable operation of this
 * deletion (ADR 0036): one that cannot complete yet, or that another attempt holds, leaves the
 * organization for a later run, and its recovery job takes the step up meanwhile.
 */
@Injectable()
export class PurgeRunner {
  private readonly logger = new Logger(PurgeRunner.name);

  constructor(
    @Inject(PURGE_STORE) private readonly store: PurgeStore,
    private readonly deletions: OrganizationDeletion,
    private readonly operations: ExternalOperations,
  ) {}

  async run(clock: () => Date = () => new Date()): Promise<PurgeRun & { organizations: PurgeRun }> {
    const organizations = await this.organizations(clock);
    let purged = 0;
    let waiting = 0;
    let failed = 0;
    for (const userId of await this.store.dueAccounts(clock(), BATCH)) {
      try {
        const outcome = await this.store.purgeAccount(userId);
        if (outcome.purged) {
          purged++;
          continue;
        }
        waiting++;
        this.logger.warn(
          { reason: outcome.reason, organizations: outcome.organizations.length },
          'account purge waits',
        );
      } catch {
        // The driver's error may carry bound data: never logged. The next run tries again.
        failed++;
        this.logger.warn('account purge failed');
      }
    }
    return { purged, waiting, failed, organizations };
  }

  private async organizations(clock: () => Date): Promise<PurgeRun> {
    let purged = 0;
    let waiting = 0;
    let failed = 0;
    for (const { id, deletionRequestedAt } of await this.store.dueOrganizations(clock(), BATCH)) {
      try {
        // Cancelled since this run listed it: nothing of it is touched (#864).
        if (!(await this.deletions.startPurge(id, deletionRequestedAt, clock))) continue;
        if (!(await this.steps(id, deletionRequestedAt, clock))) {
          waiting++;
          continue;
        }
        const outcome = await this.store.purgeOrganization(id);
        if (outcome.purged) {
          purged++;
          continue;
        }
        waiting++;
        this.logger.warn({ reason: outcome.reason }, 'organization purge waits');
      } catch {
        failed++;
        this.logger.warn('organization purge failed');
      }
    }
    return { purged, waiting, failed };
  }

  /**
   * The organization's steps outside PostgreSQL, in order: whether all completed. Each is the
   * operation this deletion recorded for it, or a new one when none was, or when the last one
   * ended unverified.
   */
  private async steps(
    organizationId: string,
    deletionRequestedAt: Date,
    clock: () => Date,
  ): Promise<boolean> {
    const requestedAt = deletionRequestedAt.toISOString();
    for (const kind of PURGE_STEPS) {
      const digest = createHash('sha256')
        .update(`organization-purge:${kind}:${organizationId}:${requestedAt}`)
        .digest('hex');
      const { id } = await this.operations.beginOnce(
        { organizationId, kind, applicationId: null, intent: { requestedAt } },
        { key: digest, request: digest },
        clock(),
      );
      try {
        const operation = await this.operations.run(organizationId, id, clock);
        if (operation.state !== 'completed') return false;
      } catch {
        // Not yet: the outside store failed, or its deletion still runs. Recovery goes on.
        this.logger.warn({ step: kind }, 'organization purge step waits');
        return false;
      }
    }
    return true;
  }
}
