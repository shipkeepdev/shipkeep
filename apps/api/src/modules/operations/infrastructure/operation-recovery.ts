import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { ExternalOperations } from '../application/external-operations';
import type { OperationRecovery } from '../application/ports';

export const EXTERNAL_OPERATIONS_QUEUE = 'external-operations';
/**
 * How long the attempt that records an operation has to finish it before recovery looks: it
 * normally ends it in seconds, and recovery then finds it ended and does nothing.
 */
const FIRST_LOOK_SECONDS = 120;

/**
 * Queues the recovery of external operations (ADR 0036): one pg-boss job per operation, in the
 * transaction that records it, carrying its organization, so that recovery reads nothing outside
 * that tenant. While an operation cannot finish, pg-boss retries its job with a growing delay, up
 * to an hour, past the 7 days after which the operation ends unverified.
 */
@Injectable()
export class PgBossOperationRecovery implements OperationRecovery, OnModuleInit {
  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(EXTERNAL_OPERATIONS_QUEUE, {
      retryLimit: 250,
      retryDelay: 60,
      retryBackoff: true,
      retryDelayMax: 3600,
      expireInSeconds: 600,
      retentionSeconds: 14 * 86400,
      deleteAfterSeconds: 7 * 86400,
    });
  }

  async schedule(organizationId: string, id: string): Promise<void> {
    await this.jobs.send(
      EXTERNAL_OPERATIONS_QUEUE,
      { organizationId, operationId: id },
      {
        singletonKey: id,
        startAfter: FIRST_LOOK_SECONDS,
        // Joins the transaction that records the operation (fixed queue name and schema).
        ...(this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {}),
      },
    );
  }
}

/** Runs the operations queued for recovery; started by `main.ts`. */
@Injectable()
export class ExternalOperationsWorker {
  private readonly logger = new Logger(ExternalOperationsWorker.name);

  constructor(
    private readonly jobs: JobQueue,
    private readonly operations: ExternalOperations,
  ) {}

  async start(): Promise<void> {
    await this.jobs.work<unknown>(EXTERNAL_OPERATIONS_QUEUE, { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        const data = job.data as Record<string, unknown> | null;
        const organizationId = data?.['organizationId'];
        const operationId = data?.['operationId'];
        if (!isTenantId(organizationId) || !isTenantId(operationId)) continue;
        try {
          await this.operations.run(organizationId, operationId);
        } catch (error: unknown) {
          // The details may come from the outside world: a fixed message, and pg-boss retries.
          this.logger.warn({ operationId }, 'external operation not finished; retrying later');
          throw error;
        }
      }
    });
  }
}
