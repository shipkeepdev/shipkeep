import { Injectable, Logger } from '@nestjs/common';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { PurgeRunner } from '../application/purge-runner';

export const PURGE_QUEUE = 'privacy-purge';
/** Every hour; pg-boss runs a schedule once across control plane instances. */
const PURGE_CRON = '41 * * * *';

/**
 * Schedules the purges (ADR 0037, section 8), and runs them once at start: after a restore from an
 * archive taken during a grace period, the purge runs again before anything else can read what it
 * erased. Started by `main.ts` with the other workers.
 */
@Injectable()
export class PurgeWorker {
  private readonly logger = new Logger(PurgeWorker.name);

  constructor(
    private readonly jobs: JobQueue,
    private readonly purges: PurgeRunner,
  ) {}

  async start(): Promise<void> {
    await this.jobs.createQueue(PURGE_QUEUE, {
      policy: 'singleton',
      retryLimit: 2,
      retryDelay: 300,
      expireInSeconds: 3600,
    });
    await this.jobs.schedule(PURGE_QUEUE, PURGE_CRON);
    await this.jobs.work(PURGE_QUEUE, { batchSize: 1 }, async () => {
      const result = await this.purges.run();
      if (result.purged || result.waiting || result.failed) this.logger.log(result, 'purges run');
    });
    await this.jobs.send(PURGE_QUEUE, {});
  }
}
