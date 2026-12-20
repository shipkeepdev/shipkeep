import { Injectable, Logger } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { BackupSchedules } from '../application/backup-schedules';

import { BACKUP_SCHEDULE_QUEUE, BackupScheduleQueue } from './backup-schedule-queue';

/** Runs the schedules whose time has come; started by `main.ts` with the agent gateway. */
@Injectable()
export class BackupScheduleWorker {
  private readonly logger = new Logger(BackupScheduleWorker.name);

  constructor(
    private readonly jobs: JobQueue,
    private readonly queue: BackupScheduleQueue,
    private readonly schedules: BackupSchedules,
  ) {}

  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      BACKUP_SCHEDULE_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      async (jobs) => {
        for (const job of jobs) await this.handle(job.data);
      },
    );
  }

  async handle(data: unknown): Promise<void> {
    const job = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    const { organizationId, scheduleId } = job;
    if (!isTenantId(organizationId) || !isTenantId(scheduleId)) return;
    const waited = typeof job['waited'] === 'number' ? job['waited'] : 0;
    let outcome: Awaited<ReturnType<BackupSchedules['run']>>;
    try {
      outcome = await this.schedules.run(organizationId, scheduleId, waited);
    } catch {
      // pg-boss keeps a failed job's error, and tries again: a fixed one, never a driver's.
      this.logger.warn({ scheduleId }, 'scheduled backup not recorded; trying again');
      throw new Error('scheduled backup not recorded');
    }
    if (outcome === 'again') await this.queue.again(organizationId, scheduleId, waited + 1);
    // Its database is deleted, or its organization: nothing is due for it any more.
    if (outcome === 'gone') await this.queue.stop(scheduleId);
  }
}
