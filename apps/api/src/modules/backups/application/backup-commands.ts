import { randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import {
  ConflictError,
  createEvent,
  NotFoundError,
  type Permission,
  Secret,
} from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import {
  acceptsConnections,
  agentsWithoutDatabases,
  runsDatabases,
} from '../../data/domain/database';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { ExternalOperations } from '../../operations/application/external-operations';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { assertCancellable, type Backup } from '../domain/backup';
import { archiveKey, partSize } from '../domain/backup-upload';

import {
  type BackedUpDatabase,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_TRANSACTION,
  BACKUP_WAKER,
  type BackupStore,
  type BackupTargetStore,
  type BackupTransaction,
  type BackupWaker,
} from './ports';

/** The backups of a database one answer lists: the last ones. */
const MAX_LISTED = 100;

/**
 * Backups of a managed database asked by a person (ADR 0038, section 6). Asking for one and giving
 * one up follow the rule of a deployment (`deploy.run`: developers on unprotected environments
 * only, SPEC 7); reading needs `environment.read`. Nothing here returns a key, a credential or an
 * address of the storage that opens anything.
 */
@Injectable()
export class BackupCommands {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    @Inject(BACKUP_WAKER) private readonly waker: BackupWaker,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    private readonly operations: ExternalOperations,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Records a backup of a running database to the organization's default target, and answers at
   * once: its server makes it afterwards. What cannot be made is refused with nothing recorded.
   */
  create(context: SecurityContext, path: BackedUpDatabase, now = new Date()): Promise<Backup> {
    return this.scoped(context, 'deploy.run', path, async () => {
      const { organizationId, databaseId } = path;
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
      if (await this.store.underway(databaseId))
        throw new ConflictError(
          'backup_running',
          'A backup of this database is already under way: wait until it ends, or cancel it.',
        );
      await this.assertServer(organizationId, place.nodeId, now);
      // Nobody removes the target, or makes another one the default, meanwhile.
      await this.targets.lock(organizationId);
      const target = (await this.targets.list(organizationId)).find((each) => each.isDefault);
      if (!target)
        throw new ConflictError(
          'backup_target_missing',
          'This organization has no backup target. An administrator adds one first.',
        );
      const id = uuidv7();
      const objectKey = archiveKey({
        prefix: target.prefix,
        databaseId,
        databaseName: database.name,
        backupId: id,
        attempt: 1,
        createdAt: now,
      });
      const backup: Backup = {
        ...path,
        id,
        databaseName: database.name,
        engine: database.engine,
        major: database.major,
        targetId: target.id,
        endpoint: target.endpoint,
        bucket: target.bucket,
        objectKey,
        state: 'starting',
        failure: null,
        attempt: 1,
        cancelledAt: null,
        retryAt: null,
        operationId: await this.operations.begin(
          {
            organizationId,
            kind: 'backup_upload_start',
            applicationId: null,
            intent: { backupId: id, targetId: target.id, objectKey },
          },
          now,
        ),
        actionId: null,
        uploadId: null,
        partSizeBytes: partSize((await this.store.lastSize(databaseId)) ?? database.diskBytes),
        sizeBytes: null,
        sha256: null,
        parts: null,
        createdAt: now,
        updatedAt: now,
        endedAt: null,
      };
      await this.store.insert(backup, new Secret(randomBytes(32).toString('hex')));
      await this.publish('backup_requested', context, backup, now, { targetId: target.id });
      await this.waker.wake(organizationId, id);
      return backup;
    });
  }

  /**
   * Gives a backup up. Its server stops once it asks for more addresses, or once the last ones
   * lapsed; what it had sent is then removed.
   */
  cancel(
    context: SecurityContext,
    path: BackedUpDatabase,
    id: string,
    now = new Date(),
  ): Promise<Backup> {
    return this.scoped(context, 'deploy.run', path, async () => {
      found(await this.store.find(path, id));
      const backup = found(await this.store.lock(id));
      assertCancellable(backup);
      if (backup.cancelledAt) return backup;
      await this.store.change(id, { cancelledAt: now }, now);
      await this.publish('backup_cancel_requested', context, backup, now);
      await this.waker.wake(path.organizationId, id);
      return { ...backup, cancelledAt: now, updatedAt: now };
    });
  }

  get(context: SecurityContext, path: BackedUpDatabase, id: string): Promise<Backup> {
    return this.scoped(context, 'environment.read', path, async () =>
      found(await this.store.find(path, id)),
    );
  }

  list(context: SecurityContext, path: BackedUpDatabase): Promise<Backup[]> {
    return this.scoped(context, 'environment.read', path, async () => {
      if (!(await this.databases.find(path, path.databaseId))) throw new NotFoundError('database');
      return this.store.list(path, MAX_LISTED);
    });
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

  private scoped<T>(
    context: SecurityContext,
    permission: Exclude<Permission, 'profile.read'>,
    { organizationId, projectId, environmentId }: BackedUpDatabase,
    work: () => Promise<T>,
  ): Promise<T> {
    const scope = { organizationId, projectId, environmentId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, scope);
        return this.transaction.runTenant(organizationId, work);
      },
      { permission, target: scope },
    );
  }

  private publish(
    what: 'backup_requested' | 'backup_cancel_requested',
    context: SecurityContext,
    backup: Backup,
    now: Date,
    payload: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type: `database.${what}`,
        organizationId: backup.organizationId,
        actor: resourceActor(context),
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
      }),
    ]);
  }
}

function found(backup: Backup | undefined): Backup {
  if (!backup) throw new NotFoundError('backup');
  return backup;
}
