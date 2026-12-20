import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { NodeHellos } from '../../fleet/application/node-hellos';
import { DATABASE_PLACES, type DatabasePlaces, type DatabaseWaker } from '../application/ports';

export const DATABASE_QUEUE = 'database-run';
const TERMINAL_ACTION = /^fleet\.action\.(succeeded|failed|cancelled|compensated|expired)$/;
/** As `operationKey` writes them. */
const DATABASE_KEY = /^db:([0-9a-f-]{36}):/;

/**
 * pg-boss queue of database operations (ADR 0004), like the deployments': at most one run waits and
 * one is active per database, a run commits with the operation it is for, and an agent action that
 * ends wakes the database that owns its key.
 */
@Injectable()
export class DatabaseQueue implements DatabaseWaker, OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
    private readonly hellos: NodeHellos,
    @Inject(DATABASE_PLACES) private readonly places: DatabasePlaces,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(DATABASE_QUEUE, {
      policy: 'stately',
      retryLimit: 5,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 600,
      retentionSeconds: 7 * 86400,
      deleteAfterSeconds: 86400,
    });
    this.unsubscribe = this.events.subscribe((event) => this.onEvent(event));
    // A server that was away may still run what a restore replaced meanwhile, and the applications
    // which could not follow.
    this.hellos.register(({ organizationId, nodeId }) =>
      this.database.runTenant(organizationId, () => this.wakeWaiting(organizationId, nodeId)),
    );
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Brings the run that waits forward, or queues one. Identifiers only, never a password. */
  async wake(
    organizationId: string,
    databaseId: string,
    delaySeconds = 0,
    failures = 0,
  ): Promise<void> {
    const job = { organizationId, databaseId, ...(failures > 0 ? { failures } : {}) };
    const options = {
      singletonKey: databaseId,
      startAfter: delaySeconds,
      ...(this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {}),
    };
    if (delaySeconds > 0) await this.jobs.send(DATABASE_QUEUE, job, options);
    else await this.jobs.upsert(DATABASE_QUEUE, job, options);
  }

  /** That server answers again, or was removed: what waited for it goes on. */
  private async wakeWaiting(organizationId: string, nodeId: string): Promise<void> {
    for (const databaseId of await this.places.waitingFor(nodeId))
      await this.wake(organizationId, databaseId);
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    if (event.type === 'fleet.node.removed' && event.organizationId)
      await this.wakeWaiting(event.organizationId, event.target.id);
    if (!TERMINAL_ACTION.test(event.type) || !event.organizationId) return;
    const key = event.payload['idempotencyKey'];
    const databaseId = typeof key === 'string' ? DATABASE_KEY.exec(key)?.[1] : undefined;
    if (databaseId && isTenantId(databaseId)) await this.wake(event.organizationId, databaseId);
  }
}
