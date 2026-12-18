import { Inject, Injectable, Logger } from '@nestjs/common';

import { PURGE_STORE, type PurgeStore } from './ports';

/** Purges handled per run; the next run takes the rest. */
const BATCH = 100;

/**
 * Runs the purges that are due (ADR 0037, section 8): at start, then periodically. A database
 * restored from an archive taken during a grace period holds the `deleting` state again, and the
 * first run after the restore purges it again: erased data never comes back. Each purge is one
 * call of the purge function, which checks for itself that it is due.
 */
@Injectable()
export class PurgeRunner {
  private readonly logger = new Logger(PurgeRunner.name);

  constructor(@Inject(PURGE_STORE) private readonly store: PurgeStore) {}

  async run(
    clock: () => Date = () => new Date(),
  ): Promise<{ readonly purged: number; readonly waiting: number; readonly failed: number }> {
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
    return { purged, waiting, failed };
  }
}
