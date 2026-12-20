import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ServerImageCleaning } from '../application/ports';
import { ServerImages } from '../application/server-images';

export const SERVER_IMAGES_QUEUE = 'server-images';
/** When the servers are asked for the images one run left, so that they do other things in between. */
const REST_SECONDS = 5 * 60;

/**
 * What makes an image useless without a deployment: an application or a database that is gone, and
 * the end of a database's update, whichever image it kept.
 */
const FREED = new Set([
  'application.deleted',
  'database.deleted',
  'database.updated',
  'database.update_undone',
]);

/**
 * pg-boss queue of the removal of old images (ADR 0030, #217), one organization at a time: at most one
 * run waits and one works for each, and a run under way when the control plane stops is done again.
 */
@Injectable()
export class ServerImagesQueue implements ServerImageCleaning, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ServerImagesQueue.name);
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
    private readonly images: ServerImages,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(SERVER_IMAGES_QUEUE, {
      policy: 'stately',
      retryLimit: 5,
      retryDelay: 60,
      retryBackoff: true,
      retryDelayMax: 3600,
      expireInSeconds: 600,
      retentionSeconds: 7 * 86400,
      deleteAfterSeconds: 86400,
    });
    this.unsubscribe = this.events.subscribe((event) => this.onEvent(event));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Runs the organizations queued; started by `main.ts`. */
  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      SERVER_IMAGES_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 5 },
      async (jobs) => {
        for (const job of jobs) await this.handle(job.data);
      },
    );
  }

  async handle(data: unknown): Promise<void> {
    const organizationId = (data as Record<string, unknown> | null)?.['organizationId'];
    if (!isTenantId(organizationId)) return;
    let left: boolean;
    try {
      left = await this.images.clean(organizationId);
    } catch {
      // pg-boss stores a failed job's error and tries it again: never the driver's details.
      this.logger.warn({ organizationId }, 'old images could not be looked for');
      throw new Error('server images run failed');
    }
    if (left) await this.ask(organizationId, REST_SECONDS);
  }

  async ask(organizationId: string, delaySeconds = 0): Promise<void> {
    await this.jobs.send(
      SERVER_IMAGES_QUEUE,
      { organizationId },
      {
        singletonKey: organizationId,
        ...(delaySeconds > 0 ? { startAfter: delaySeconds } : {}),
        // Joins the change's transaction when there is one (fixed queue name and schema).
        ...(this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {}),
      },
    );
  }

  private async onEvent({ type, organizationId }: DomainEvent): Promise<void> {
    if (organizationId && FREED.has(type)) await this.ask(organizationId);
  }
}
