import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { retryDelay, strandedRuns } from '../../../platform/jobs/stranded-runs';
import { BackupRuns } from '../application/backup-runs';

import { BACKUP_QUEUE, BackupQueue } from './backup-queue';

/** Backups run at once by this process: one whose storage is slow does not hold the others. */
const CONCURRENCY = 4;
/** How often, and how many, backups whose last run failed for good are woken again. */
const SWEEP_MS = 5 * 60_000;
const SWEEP_LIMIT = 500;

/** Runs the backups from the queue; started by `main.ts` with the agent gateway. */
@Injectable()
export class BackupWorker implements OnModuleDestroy {
  private readonly logger = new Logger(BackupWorker.name);
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly queue: BackupQueue,
    private readonly runs: BackupRuns,
  ) {}

  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      BACKUP_QUEUE,
      { batchSize: 1, localConcurrency: CONCURRENCY, pollingIntervalSeconds: 2 },
      async (jobs) => {
        for (const job of jobs) await this.handle(job.data, job.signal);
      },
    );
    await this.sweepQuietly();
    this.sweeper = setInterval(() => void this.sweepQuietly(), SWEEP_MS);
    this.sweeper.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweeper);
  }

  /** One run. One that fails is queued again with a growing delay: no retry here ends. */
  async handle(data: unknown, cancel?: AbortSignal): Promise<void> {
    const job = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    const { organizationId, backupId } = job;
    if (!isTenantId(organizationId) || !isTenantId(backupId)) return;
    try {
      const seconds = await this.runs.run(organizationId, backupId, undefined, cancel);
      if (seconds !== undefined) await this.queue.wake(organizationId, backupId, seconds);
    } catch {
      // Errors may carry a driver's or a storage's details: never persist or log them.
      const failures = (typeof job['failures'] === 'number' ? job['failures'] : 0) + 1;
      this.logger.warn({ backupId, failures }, 'backup run failed');
      await this.queue.wake(organizationId, backupId, retryDelay(failures), failures);
    }
  }

  private async sweepQuietly(): Promise<void> {
    try {
      for (const { organizationId, backupId } of await strandedRuns(
        this.jobs,
        BACKUP_QUEUE,
        SWEEP_LIMIT,
      ))
        if (isTenantId(organizationId) && isTenantId(backupId))
          await this.queue.wake(organizationId, backupId);
    } catch {
      this.logger.warn('stranded backup sweep failed');
    }
  }
}
