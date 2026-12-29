import { Injectable, Logger } from '@nestjs/common';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { IdentityRetention } from '../application/identity-retention';

export const IDENTITY_RETENTION_QUEUE = 'identity-retention';
/** Every day at 03:17 UTC, after the nightly backup; pg-boss runs it once across instances. */
const IDENTITY_RETENTION_CRON = '17 3 * * *';

/** Schedules and runs the retention of identity records; started by `main.ts` with the others. */
@Injectable()
export class IdentityRetentionWorker {
  private readonly logger = new Logger(IdentityRetentionWorker.name);

  constructor(
    private readonly jobs: JobQueue,
    private readonly retention: IdentityRetention,
  ) {}

  async start(): Promise<void> {
    await this.jobs.createQueue(IDENTITY_RETENTION_QUEUE, {
      policy: 'singleton',
      retryLimit: 2,
      retryDelay: 600,
      expireInSeconds: 3600,
    });
    await this.jobs.schedule(IDENTITY_RETENTION_QUEUE, IDENTITY_RETENTION_CRON);
    await this.jobs.work(IDENTITY_RETENTION_QUEUE, { batchSize: 1 }, async () => {
      this.logger.log(await this.retention.run(), 'identity retention done');
    });
  }
}
