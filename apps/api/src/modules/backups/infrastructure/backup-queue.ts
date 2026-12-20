import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { BackupWaker } from '../application/ports';

export const BACKUP_QUEUE = 'backup-run';
const TERMINAL_ACTION = /^fleet\.action\.(succeeded|failed|cancelled|compensated|expired)$/;
/** As `dumpKey` writes them. */
const BACKUP_KEY = /^bk:([0-9a-f-]{36}):/;
/** The external operations a backup waits for, once they end. */
const UPLOAD = /^backup\.upload_(started|completed|failed|unverified)$/;

/**
 * pg-boss queue of backups (ADR 0004), like the databases': at most one run waits and one is active
 * per backup, a run commits with the request it is for, and an agent action or an external
 * operation that ends wakes the backup it belongs to.
 */
@Injectable()
export class BackupQueue implements BackupWaker, OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(BACKUP_QUEUE, {
      policy: 'stately',
      retryLimit: 5,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: 300,
      // Longer than a storage has to put an archive together.
      expireInSeconds: 1200,
      retentionSeconds: 7 * 86400,
      deleteAfterSeconds: 86400,
    });
    this.unsubscribe = this.events.subscribe((event) => this.onEvent(event));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Brings the run that waits forward, or queues one. Identifiers only, never a secret. */
  async wake(
    organizationId: string,
    backupId: string,
    delaySeconds = 0,
    failures = 0,
  ): Promise<void> {
    const job = { organizationId, backupId, ...(failures > 0 ? { failures } : {}) };
    const options = {
      singletonKey: backupId,
      startAfter: delaySeconds,
      ...(this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {}),
    };
    if (delaySeconds > 0) await this.jobs.send(BACKUP_QUEUE, job, options);
    else await this.jobs.upsert(BACKUP_QUEUE, job, options);
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    if (!event.organizationId) return;
    const { idempotencyKey: key, backupId: named } = event.payload;
    const owner = TERMINAL_ACTION.test(event.type)
      ? typeof key === 'string' && BACKUP_KEY.exec(key)?.[1]
      : UPLOAD.test(event.type) && named;
    if (isTenantId(owner)) await this.wake(event.organizationId, owner);
  }
}
