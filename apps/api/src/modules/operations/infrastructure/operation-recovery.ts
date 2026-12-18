import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { ExternalOperations } from '../application/external-operations';
import type { OperationRecovery } from '../application/ports';
import { CLAIM_MS } from '../domain/external-operation';

export const EXTERNAL_OPERATIONS_QUEUE = 'external-operations';
export const EXTERNAL_OPERATIONS_SWEEP_QUEUE = 'external-operations-sweep';
/** Every quarter of an hour, each organization with operations has them swept. */
export const EXTERNAL_OPERATIONS_SWEEP_CRON = '*/15 * * * *';
/**
 * How long the attempt that records an operation has to finish it before recovery looks: it
 * normally ends it in seconds, and recovery then finds it ended and does nothing.
 */
const FIRST_LOOK_SECONDS = 120;

/**
 * Queues the recovery of external operations (ADR 0036): one pg-boss job per operation, in the
 * transaction that records it, carrying its organization, so that recovery reads nothing outside
 * that tenant. While an operation cannot finish, pg-boss retries its job with a growing delay, up
 * to an hour, past the 7 days after which a pending one ends unverified. A job has a finite life,
 * though: an audit store down longer than its retries, or a job left past its retention, would
 * leave its operation unfinished. So each organization with operations also gets a schedule of
 * its own, kept in pg-boss for good, whose sweep takes up its operations that no attempt touched
 * for half an hour, under that organization's row security.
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
      // As long as a claim: the attempt's fence closes a minute before pg-boss would cancel it.
      expireInSeconds: CLAIM_MS / 1000,
      retentionSeconds: 14 * 86400,
      deleteAfterSeconds: 7 * 86400,
    });
    await this.jobs.createQueue(EXTERNAL_OPERATIONS_SWEEP_QUEUE, {
      retryLimit: 2,
      retryDelay: 60,
      // Its period: once pg-boss cancels it, it starts no further operation, and the attempt under
      // way stops as at its fence and is taken up again later.
      expireInSeconds: 900,
      deleteAfterSeconds: 86400,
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
        ...this.transaction(),
      },
    );
  }

  async watch(organizationId: string): Promise<void> {
    // One schedule per organization, keyed by its id: recording it again changes nothing.
    await this.jobs.schedule(
      EXTERNAL_OPERATIONS_SWEEP_QUEUE,
      EXTERNAL_OPERATIONS_SWEEP_CRON,
      { organizationId },
      { key: organizationId, ...this.transaction() },
    );
  }

  private transaction() {
    return this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {};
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
    await this.jobs.work<unknown>(
      EXTERNAL_OPERATIONS_SWEEP_QUEUE,
      { batchSize: 1 },
      async (jobs) => {
        for (const job of jobs) {
          const data = job.data as Record<string, unknown> | null;
          const organizationId = data?.['organizationId'];
          if (!isTenantId(organizationId)) continue;
          let swept: { taken: number; left: number };
          try {
            swept = await this.operations.sweep(organizationId, undefined, job.signal);
          } catch {
            // pg-boss keeps a failed job's error: a fixed one, never what the database said.
            this.logger.warn(
              { organizationId },
              'external operations sweep failed; retrying later',
            );
            throw new Error('external operations sweep failed');
          }
          const { taken, left } = swept;
          if (left)
            this.logger.warn(
              { organizationId, taken, left },
              'external operations still unfinished',
            );
        }
      },
    );
    await this.jobs.work<unknown>(EXTERNAL_OPERATIONS_QUEUE, { batchSize: 1 }, async (jobs) => {
      for (const job of jobs) {
        const data = job.data as Record<string, unknown> | null;
        const organizationId = data?.['organizationId'];
        const operationId = data?.['operationId'];
        if (!isTenantId(organizationId) || !isTenantId(operationId)) continue;
        try {
          await this.operations.run(organizationId, operationId, undefined, undefined, job.signal);
        } catch {
          // The details may come from the outside world, and pg-boss keeps a failed job's error:
          // a fixed one, logged and thrown, and pg-boss retries.
          this.logger.warn({ operationId }, 'external operation not finished; retrying later');
          throw new Error('external operation not finished');
        }
      }
    });
  }
}
