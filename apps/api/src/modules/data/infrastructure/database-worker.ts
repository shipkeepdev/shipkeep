import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { retryDelay, strandedRuns } from '../../../platform/jobs/stranded-runs';
import { DatabaseRuns } from '../application/database-runs';

import { DATABASE_QUEUE, DatabaseQueue } from './database-queue';

/** While its server works, a database is checked again at least this often (lost wake-ups). */
const RECHECK_SECONDS = 15;
/** How often, and how many, databases whose last run failed for good are woken again. */
const SWEEP_MS = 5 * 60_000;
const SWEEP_LIMIT = 500;

/** Runs the operations of databases from the queue; started by `main.ts` with the agent gateway. */
@Injectable()
export class DatabaseWorker implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseWorker.name);
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly queue: DatabaseQueue,
    private readonly runs: DatabaseRuns,
  ) {}

  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      DATABASE_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      async (jobs) => {
        for (const job of jobs) await this.handle(job.data);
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
  async handle(data: unknown): Promise<void> {
    const job = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    const { organizationId, databaseId } = job;
    if (!isTenantId(organizationId) || !isTenantId(databaseId)) return;
    try {
      if ((await this.runs.run(organizationId, databaseId)) === 'wait')
        await this.queue.wake(organizationId, databaseId, RECHECK_SECONDS);
    } catch {
      // Errors may carry driver details: never persist or log them.
      const failures = (typeof job['failures'] === 'number' ? job['failures'] : 0) + 1;
      this.logger.warn({ databaseId, failures }, 'database run failed');
      await this.queue.wake(organizationId, databaseId, retryDelay(failures), failures);
    }
  }

  private async sweepQuietly(): Promise<void> {
    try {
      for (const { organizationId, databaseId } of await strandedRuns(
        this.jobs,
        DATABASE_QUEUE,
        SWEEP_LIMIT,
      ))
        if (isTenantId(organizationId) && isTenantId(databaseId))
          await this.queue.wake(organizationId, databaseId);
    } catch {
      this.logger.warn('stranded database sweep failed');
    }
  }
}
