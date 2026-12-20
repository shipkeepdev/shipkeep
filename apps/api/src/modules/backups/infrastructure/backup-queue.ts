import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { NodeHellos } from '../../fleet/application/node-hellos';
import { type BackupWaker, RESTORE_TEST_STORE, type RestoreTestStore } from '../application/ports';

export const BACKUP_QUEUE = 'backup-run';
const TERMINAL_ACTION = /^fleet\.action\.(succeeded|failed|cancelled|compensated|expired)$/;
/** As `dumpKey` writes them, and `testKey`. */
const BACKUP_KEY = /^bk:([0-9a-f-]{36}):/;
const TEST_KEY = /^rt:([0-9a-f-]{36}):/;
/** The external operations a backup waits for, once they end. */
const UPLOAD = /^backup\.upload_(started|completed|failed|unverified)$/;

/**
 * pg-boss queue of backups and of their restore tests (ADR 0004), like the databases': at most one
 * run of each waits and one is active per backup, a run commits with the request it is for, and an
 * agent action or an external operation that ends wakes the one it belongs to.
 */
@Injectable()
export class BackupQueue implements BackupWaker, OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
    private readonly hellos: NodeHellos,
    @Inject(RESTORE_TEST_STORE) private readonly tests: Pick<RestoreTestStore, 'leftOn'>,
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
    // A server that was away may still have what a test made there.
    this.hellos.register(({ organizationId, nodeId }) =>
      this.database.runTenant(organizationId, () => this.wakeTestsOn(organizationId, nodeId)),
    );
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Brings the run that waits forward, or queues one. Identifiers only, never a secret. */
  wake(organizationId: string, backupId: string, delaySeconds = 0, failures = 0): Promise<void> {
    return this.send({ organizationId, backupId }, backupId, delaySeconds, failures);
  }

  wakeTest(
    organizationId: string,
    backupId: string,
    delaySeconds = 0,
    failures = 0,
  ): Promise<void> {
    const job = { organizationId, backupId, test: true };
    return this.send(job, `test:${backupId}`, delaySeconds, failures);
  }

  private async send(
    subject: Readonly<Record<string, unknown>>,
    singletonKey: string,
    delaySeconds: number,
    failures: number,
  ): Promise<void> {
    const job = { ...subject, ...(failures > 0 ? { failures } : {}) };
    const options = {
      singletonKey,
      startAfter: delaySeconds,
      ...(this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {}),
    };
    if (delaySeconds > 0) await this.jobs.send(BACKUP_QUEUE, job, options);
    else await this.jobs.upsert(BACKUP_QUEUE, job, options);
  }

  /** The tests that may have left something on that server. */
  private async wakeTestsOn(organizationId: string, nodeId: string): Promise<void> {
    for (const backupId of await this.tests.leftOn(nodeId))
      await this.wakeTest(organizationId, backupId);
  }

  private async onEvent({ type, organizationId, payload, target }: DomainEvent): Promise<void> {
    if (!organizationId) return;
    if (type === 'fleet.node.removed') await this.wakeTestsOn(organizationId, target.id);
    const { idempotencyKey: key, backupId: named } = payload;
    if (UPLOAD.test(type) && isTenantId(named)) await this.wake(organizationId, named);
    if (!TERMINAL_ACTION.test(type) || typeof key !== 'string') return;
    const backup = BACKUP_KEY.exec(key)?.[1];
    if (isTenantId(backup)) await this.wake(organizationId, backup);
    const tested = TEST_KEY.exec(key)?.[1];
    if (isTenantId(tested)) await this.wakeTest(organizationId, tested);
  }
}
