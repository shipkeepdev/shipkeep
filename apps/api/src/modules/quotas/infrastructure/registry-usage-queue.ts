import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { REGISTRY_USAGE_QUEUE } from '../application/ports';
import { RegistryUsage } from '../application/registry-usage';

/**
 * What changes an organization's images in the registry: a build pushed, image retention removing
 * tags (ADR 0030), or a rollback that names an image again (#888). The daily retention run asks for
 * every organization as well.
 */
export const REGISTRY_CHANGES = new Set([
  'release.image_built',
  'release.image_restored',
  'application.images_pruned',
]);

/**
 * pg-boss queue of registry measures (ADR 0037, section 6), one organization at a time: `stately`
 * keeps at most one queued and one active measure per organization, so a burst of pushes measures
 * once after them. A change queues its measure in its own transaction, which joins the change's.
 */
@Injectable()
export class RegistryUsageQueue implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RegistryUsageQueue.name);
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
    private readonly usage: RegistryUsage,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(REGISTRY_USAGE_QUEUE, {
      policy: 'stately',
      retryLimit: 5,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: 600,
      retentionSeconds: 7 * 86400,
      deleteAfterSeconds: 86400,
    });
    this.unsubscribe = this.events.subscribe((event) => this.onEvent(event));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Measures each organization queued; started by `main.ts`. */
  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      REGISTRY_USAGE_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 5 },
      async (jobs) => {
        for (const job of jobs) {
          const data = job.data as Record<string, unknown> | null;
          if (data?.['all'] === true) {
            const { organizations } = await this.usage.measureAll();
            this.logger.log({ organizations }, 'registry usage measured');
            continue;
          }
          const organizationId = data?.['organizationId'];
          if (!isTenantId(organizationId)) continue;
          // A failure is retried by pg-boss; errors may carry the registry's details, never logged.
          const bytes = await this.usage.measure(organizationId);
          this.logger.debug({ organizationId, bytes }, 'registry usage measured');
        }
      },
    );
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    const organizationId = event.organizationId;
    if (!organizationId || !REGISTRY_CHANGES.has(event.type)) return;
    const inTransaction = this.database.inTransaction();
    await this.jobs.send(
      REGISTRY_USAGE_QUEUE,
      { organizationId },
      {
        singletonKey: organizationId,
        // Joins the change's transaction when there is one (fixed queue name and schema).
        ...(inTransaction ? { db: fromPrisma(this.database.client) } : {}),
      },
    );
  }
}
