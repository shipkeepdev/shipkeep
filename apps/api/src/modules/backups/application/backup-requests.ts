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
import {
  PIPELINE_STORE,
  type PipelineStore,
  VOLUME_STORE,
  type VolumeStore,
} from '../../deployments/application/ports';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import { ExternalOperations } from '../../operations/application/external-operations';
import {
  type Backup,
  type BackupSubject,
  copiedName,
  ofDatabase,
  ofVolume,
} from '../domain/backup';
import { archiveKey, partSize } from '../domain/backup-upload';

import { BackupSources, copiable } from './backup-sources';
import {
  type BackedUpDatabase,
  type BackedUpEnvironment,
  type BackedUpVolume,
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
    @Inject(VOLUME_STORE) private readonly volumes: VolumeStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    private readonly sources: BackupSources,
    private readonly operations: ExternalOperations,
    private readonly events: DomainEventBus,
  ) {}

  /** Of a running database. */
  async record(path: BackedUpDatabase, by: BackupRequester, now: Date): Promise<Backup> {
    const { databaseId } = path;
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
    if (await this.store.underway({ databaseId })) throw backupRunning('database');
    const { id, name: databaseName, engine, major, cpuMillis, memoryBytes, diskBytes } = database;
    return this.begin(
      path,
      ofDatabase({ databaseId: id, databaseName, engine, major, cpuMillis, memoryBytes }),
      { nodeId: place.nodeId, diskBytes },
      (await this.store.lastSize({ databaseId })) ?? diskBytes,
      by,
      now,
    );
  }

  /** Of a volume of an application, attached or not, running or not. */
  async recordVolume(
    path: BackedUpVolume,
    { pause, ...by }: BackupRequester & { readonly pause: boolean },
    now: Date,
  ): Promise<Backup> {
    const { volumeId } = path;
    // Neither deleted nor backed up by anyone else between here and the backup's own row.
    const found = await this.volumes.lock(path, volumeId);
    if (!found) throw new NotFoundError('volume');
    const { volume } = found;
    // Its files alone would be no backup of a database at work.
    if (volume.database)
      throw new ConflictError(
        'volume_of_database',
        'This volume holds a managed database: back the database up instead.',
      );
    if (volume.serverRemoved)
      throw new ConflictError(
        'volume_server_removed',
        'The server that holds this volume was removed, so it cannot be backed up.',
      );
    if (!copiable(volume, now))
      throw new ConflictError(
        'volume_not_ready',
        'This volume is not on its server yet, or is being deleted: there is nothing to back up.',
      );
    if (await this.store.underway({ volumeId })) throw backupRunning('volume');
    if (pause && (await this.sources.deploying(volume)))
      throw new ConflictError(
        'application_deploying',
        'A deployment of this application is under way, and a backup with backup.pause would freeze it: try again once it has ended.',
      );
    return this.begin(
      path,
      ofVolume({
        applicationId: volume.application?.id ?? null,
        applicationName: volume.application?.name ?? null,
        volumeId,
        volumeName: volume.name,
        pause,
      }),
      { nodeId: volume.nodeId, diskBytes: volume.sizeBytes },
      (await this.store.lastSize({ volumeId })) ?? volume.usedBytes ?? volume.sizeBytes,
      by,
      now,
    );
  }

  /** Records it, to the default target, in parts that fit `expectedBytes`. */
  private async begin(
    { organizationId, projectId, environmentId }: BackedUpEnvironment,
    subject: BackupSubject,
    { nodeId, diskBytes }: { readonly nodeId: string; readonly diskBytes: number },
    expectedBytes: number,
    { actor, scheduleId }: BackupRequester,
    now: Date,
  ): Promise<Backup> {
    // A person is told at once. A scheduled backup waits for the server, and fails if it stays away.
    if (!scheduleId) await this.assertServer(organizationId, nodeId, now);
    // Nobody removes the target, or makes another one the default, meanwhile.
    await this.targets.lock(organizationId);
    const target = (await this.targets.list(organizationId)).find((each) => each.isDefault);
    if (!target) throw backupTargetMissing();
    const id = uuidv7();
    const objectKey = archiveKey({
      prefix: target.prefix,
      of: subject,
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
      ...subject,
      id,
      organizationId,
      projectId,
      environmentId,
      diskBytes,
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
      partSizeBytes: partSize(expectedBytes),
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
    // The same release of the agent brought both.
    if (!runsDatabases(node.facts['agent_version'])) throw agentsWithoutDatabases([node.name]);
  }
}

function backupRunning(what: 'database' | 'volume'): ConflictError {
  return new ConflictError(
    'backup_running',
    `A backup of this ${what} is already under way: wait until it ends, or cancel it.`,
  );
}

export function backupTargetMissing(): ConflictError {
  return new ConflictError(
    'backup_target_missing',
    'This organization has no backup target. An administrator adds one first.',
  );
}

/** An event of what is backed up about one of its backups: never a key, an address or a secret. */
export function backupEvent(
  what: string,
  backup: Backup,
  actor: Actor,
  now: Date,
  payload: Readonly<Record<string, unknown>> = {},
): DomainEvent {
  const { subject, organizationId, projectId, environmentId } = backup;
  return createEvent({
    type: `${subject}.${what}`,
    organizationId,
    actor,
    target: { type: subject, id: backup.databaseId ?? backup.volumeId ?? backup.id },
    payload: {
      projectId,
      environmentId,
      ...(subject === 'database'
        ? { databaseId: backup.databaseId }
        : { applicationId: backup.applicationId, volumeId: backup.volumeId }),
      name: copiedName(backup),
      backupId: backup.id,
      ...payload,
    },
    occurredAt: now,
  });
}
