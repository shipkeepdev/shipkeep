import { randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import {
  type Actor,
  ConflictError,
  createEvent,
  type DomainEvent,
  NotFoundError,
  Secret,
} from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { beingReplaced, DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import {
  acceptsConnections,
  agentsWithoutDatabases,
  runsDatabases,
} from '../../data/domain/database';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import { ExternalOperations } from '../../operations/application/external-operations';
import type { Backup } from '../domain/backup';
import { archiveKey, partSize } from '../domain/backup-upload';

import {
  type BackedUpDatabase,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_WAKER,
  type BackupStore,
  type BackupTargetStore,
  type BackupWaker,
} from './ports';

/** Who asks for a backup: a person, or a schedule whose time has come. */
export interface BackupRequester {
  readonly actor: Actor;
  readonly scheduleId?: string;
}

/**
 * Records a backup to the organization's default target, in the caller's tenant transaction. What
 * cannot be made is refused before anything is written.
 */
@Injectable()
export class BackupRequests {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_WAKER) private readonly waker: BackupWaker,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    private readonly operations: ExternalOperations,
    private readonly events: DomainEventBus,
  ) {}

  async record(
    path: BackedUpDatabase,
    { actor, scheduleId }: BackupRequester,
    now: Date,
  ): Promise<Backup> {
    const { organizationId, projectId, environmentId, databaseId } = path;
    // Neither stopped nor backed up by anyone else between here and the backup's own row.
    await this.databases.lock(databaseId);
    const stored = await this.databases.find(path, databaseId);
    if (!stored) throw new NotFoundError('database');
    const { database, place } = stored;
    if (place.nodeRemoved)
      throw new ConflictError(
        'database_server_removed',
        'The server that holds the data of this database was removed, so it cannot be backed up.',
      );
    // A rotation of its password stops nothing.
    if (!acceptsConnections(database.state))
      throw new ConflictError(
        'database_not_running',
        'Only a running database can be backed up: start it, then try again.',
        { state: database.state },
      );
    // It is stopped as soon as the restored data can take its place.
    if (beingReplaced(stored))
      throw new ConflictError(
        'database_restoring',
        'A restore in place of this database is under way: back it up once it has ended.',
      );
    if (await this.store.underway(databaseId))
      throw new ConflictError(
        'backup_running',
        'A backup of this database is already under way: wait until it ends, or cancel it.',
      );
    // A person is told at once. A scheduled backup waits for the server, and fails if it stays away.
    if (!scheduleId) await this.assertServer(organizationId, place.nodeId, now);
    // Nobody removes the target, or makes another one the default, meanwhile.
    await this.targets.lock(organizationId);
    const target = (await this.targets.list(organizationId)).find((each) => each.isDefault);
    if (!target) throw backupTargetMissing();
    const id = uuidv7();
    const objectKey = archiveKey({
      prefix: target.prefix,
      databaseId,
      databaseName: database.name,
      backupId: id,
      attempt: 1,
      createdAt: now,
    });
    const operationId = await this.operations.begin(
      {
        organizationId,
        kind: 'backup_upload_start',
        applicationId: null,
        intent: { backupId: id, targetId: target.id, objectKey },
      },
      now,
    );
    const backup: Backup = {
      id,
      organizationId,
      projectId,
      environmentId,
      databaseId,
      databaseName: database.name,
      engine: database.engine,
      major: database.major,
      cpuMillis: database.cpuMillis,
      memoryBytes: database.memoryBytes,
      diskBytes: database.diskBytes,
      targetId: target.id,
      endpoint: target.endpoint,
      bucket: target.bucket,
      objectKey,
      state: 'starting',
      failure: null,
      attempt: 1,
      cancelledAt: null,
      retryAt: null,
      operationId,
      actionId: null,
      uploadId: null,
      partSizeBytes: partSize((await this.store.lastSize(databaseId)) ?? database.diskBytes),
      sizeBytes: null,
      sha256: null,
      parts: null,
      tables: null,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
      scheduled: scheduleId !== undefined,
      scheduleId: scheduleId ?? null,
      deletedAt: null,
    };
    await this.store.insert(backup, new Secret(randomBytes(32).toString('hex')));
    await this.events.publish([
      backupEvent('backup_requested', backup, actor, now, {
        targetId: target.id,
        ...(scheduleId ? { scheduleId } : {}),
      }),
    ]);
    await this.waker.wake(organizationId, id);
    return backup;
  }

  /** A server that is away would leave the backup waiting for it, and an older agent refuse it. */
  private async assertServer(organizationId: string, nodeId: string, now: Date): Promise<void> {
    const node = (await this.pipeline.nodes(organizationId)).find(({ id }) => id === nodeId);
    if (!node) throw new NotFoundError('node');
    const status = observedStatus({ ...node, status: node.status as NodeStatus }, now);
    if (status === 'down' || status === 'enrolling')
      throw new ConflictError(
        'server_unreachable',
        `The server ${node.name} does not answer: a backup needs it connected.`,
      );
    if (!runsDatabases(node.facts['agent_version'])) throw agentsWithoutDatabases([node.name]);
  }
}

export function backupTargetMissing(): ConflictError {
  return new ConflictError(
    'backup_target_missing',
    'This organization has no backup target. An administrator adds one first.',
  );
}

/** An event of a database about one of its backups: never a key, an address or a secret. */
export function backupEvent(
  what: string,
  backup: Backup,
  actor: Actor,
  now: Date,
  payload: Readonly<Record<string, unknown>> = {},
): DomainEvent {
  return createEvent({
    type: `database.${what}`,
    organizationId: backup.organizationId,
    actor,
    target: { type: 'database', id: backup.databaseId ?? backup.id },
    payload: {
      projectId: backup.projectId,
      environmentId: backup.environmentId,
      databaseId: backup.databaseId,
      name: backup.databaseName,
      backupId: backup.id,
      ...payload,
    },
    occurredAt: now,
  });
}
