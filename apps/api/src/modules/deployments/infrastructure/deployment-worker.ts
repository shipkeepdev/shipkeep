import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { retryDelay, strandedRuns } from '../../../platform/jobs/stranded-runs';
import { DeploymentPipeline } from '../application/deployment-pipeline';

import { DEPLOYMENT_QUEUE, DeploymentQueue } from './deployment-queue';

/** While agents work, a deployment is checked again at least this often (lost wake-ups). */
const RECHECK_SECONDS = 15;
/** How often, and how many, deployments whose last run failed for good are woken again. */
const SWEEP_MS = 5 * 60_000;
const SWEEP_LIMIT = 500;

/** Runs deployment pipelines from the queue; started by `main.ts` with the agent gateway. */
@Injectable()
export class DeploymentWorker implements OnModuleDestroy {
  private readonly logger = new Logger(DeploymentWorker.name);
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly queue: DeploymentQueue,
    private readonly pipeline: DeploymentPipeline,
  ) {}

  async start(): Promise<void> {
    this.pipeline.listening(new Date());
    await this.jobs.work<unknown>(
      DEPLOYMENT_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      async (jobs) => {
        for (const job of jobs) await this.handle(job.data);
      },
    );
    // Deployments left without a job, by retries that ended before a restart or while it ran.
    await this.sweepQuietly();
    this.sweeper = setInterval(() => void this.sweepQuietly(), SWEEP_MS);
    this.sweeper.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweeper);
  }

  /**
   * Runs one deployment. A run that fails is queued again with a growing delay instead of being
   * left to pg-boss retries, which end: a deployment that nothing wakes would keep its
   * application's slot until someone cancelled it (issue #486).
   */
  async handle(data: unknown): Promise<void> {
    const job = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    const organizationId = job['organizationId'];
    const deploymentId = job['deploymentId'];
    if (!isTenantId(organizationId) || !isTenantId(deploymentId)) return;
    let outcome: 'wait' | 'done';
    try {
      outcome = await this.pipeline.run(organizationId, deploymentId);
    } catch {
      // Errors may carry driver details: never persist or log them.
      const failures = (typeof job['failures'] === 'number' ? job['failures'] : 0) + 1;
      this.logger.warn({ deploymentId, failures }, 'deployment pipeline run failed');
      // When this enqueue fails too, the job fails, and pg-boss retries it.
      await this.queue.wake(organizationId, deploymentId, retryDelay(failures), failures);
      return;
    }
    if (outcome === 'wait') await this.queue.wake(organizationId, deploymentId, RECHECK_SECONDS);
  }

  /** Wakes the deployments whose latest job failed for good; returns how many. */
  async sweep(): Promise<number> {
    let woken = 0;
    for (const data of await strandedRuns(this.jobs, DEPLOYMENT_QUEUE, SWEEP_LIMIT)) {
      const { organizationId, deploymentId } = data;
      if (!isTenantId(organizationId) || !isTenantId(deploymentId)) continue;
      // A finished deployment's run does nothing; an unfinished one resumes.
      await this.queue.wake(organizationId, deploymentId);
      woken++;
    }
    return woken;
  }

  private async sweepQuietly(): Promise<void> {
    try {
      const woken = await this.sweep();
      if (woken) this.logger.warn({ woken }, 'deployments woken after their runs failed for good');
    } catch {
      this.logger.warn('stranded deployment sweep failed');
    }
  }
}
