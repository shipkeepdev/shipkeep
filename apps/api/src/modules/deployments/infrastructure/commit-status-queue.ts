import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { CommitStatuses } from '../application/commit-statuses';

export const COMMIT_STATUS_QUEUE = 'commit-statuses';

/** The changes of a deployment its commit shows: that it began, and how it ended. */
export function changesTheStatus(event: DomainEvent): boolean {
  return (
    event.type === 'deployment.queued' ||
    event.type === 'deployment.failed' ||
    event.type === 'deployment.cancelled' ||
    (event.type === 'deployment.advanced' && event.payload['to'] === 'succeeded')
  );
}

/**
 * pg-boss queue of the deployments whose commit shows something new (#845). A change sends its job
 * in its own transaction, one row and no lock another deployment waits for: the job exists when
 * the change does, and GitHub is asked by the worker, never by the deployment. Each job records a
 * durable operation, whose recovery takes over from its first attempt (ADR 0036).
 */
@Injectable()
export class CommitStatusQueue implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CommitStatusQueue.name);
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
    private readonly statuses: CommitStatuses,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(COMMIT_STATUS_QUEUE, {
      // Only what records the operation is tried again here.
      retryLimit: 10,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: 600,
      expireInSeconds: 300,
      retentionSeconds: 7 * 86400,
      deleteAfterSeconds: 86400,
    });
    this.unsubscribe = this.events.subscribe((event) => this.onEvent(event));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Shows the state of each deployment queued; started by `main.ts`. */
  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      COMMIT_STATUS_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      async (jobs) => {
        for (const job of jobs) await this.handle(job.data);
      },
    );
  }

  /** A job's payload is checked again here: it crossed the database. */
  async handle(data: unknown): Promise<void> {
    const { organizationId, deploymentId } = (data ?? {}) as Record<string, unknown>;
    if (!isTenantId(organizationId) || !isTenantId(deploymentId)) return;
    try {
      await this.statuses.show(organizationId, deploymentId);
    } catch {
      // pg-boss keeps a failed job's error: a fixed one, never what the database said.
      this.logger.warn({ deploymentId }, 'commit status not recorded; retrying later');
      throw new Error('commit status not recorded');
    }
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    const { organizationId, target } = event;
    if (!organizationId || !changesTheStatus(event)) return;
    await this.jobs.send(
      COMMIT_STATUS_QUEUE,
      { organizationId, deploymentId: target.id },
      // Joins the change's transaction (fixed queue name and schema).
      this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {},
    );
  }
}
