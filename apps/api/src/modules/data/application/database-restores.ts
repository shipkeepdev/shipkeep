import { Inject, Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { backupEvent } from '../../backups/application/backup-requests';
import { BackupRestores } from '../../backups/application/backup-restores';
import type { BackedUpEnvironment } from '../../backups/application/ports';
import { dockerVolumeName } from '../../deployments/domain/volumes';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { type DatabaseRequest, type DatabaseTarget, VOLUME_NAME } from '../domain/database';
import { databaseToRestore, setAside } from '../domain/database-restore';

import { DatabaseCreation } from './database-creation';
import {
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  type DatabaseStore,
  type DatabaseTransaction,
  type StoredDatabase,
} from './ports';

/** Where a person restores a backup, and as what. What is left out is as the backed up one was. */
export type RestoreRequest = Omit<DatabaseRequest, 'engine'> & {
  readonly projectId?: string;
  readonly environmentId?: string;
  readonly serverId?: string;
};

/**
 * Restores of backups into new databases (ADR 0038, section 7). Nothing is replaced, so nothing is
 * confirmed. It needs `deploy.run` where the database is created, and in the environment the backup
 * comes from: with a right to read there alone, a developer could otherwise read the data of
 * production in a database of their own.
 */
@Injectable()
export class DatabaseRestores {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_TRANSACTION) private readonly transaction: DatabaseTransaction,
    private readonly creation: DatabaseCreation,
    private readonly backups: BackupRestores,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  /** Answers once the database is recorded and placed; its server does the rest afterwards. */
  intoNew(
    context: SecurityContext,
    from: BackedUpEnvironment,
    backupId: string,
    { projectId, environmentId, serverId, ...request }: RestoreRequest,
    clock = () => new Date(),
  ): Promise<{ stored: StoredDatabase; zone: string }> {
    const { organizationId } = from;
    const into: DatabaseTarget = {
      organizationId,
      projectId: projectId ?? from.projectId,
      environmentId: environmentId ?? from.environmentId,
    };
    return this.allowed(context, from, () =>
      this.allowed(context, into, () =>
        this.transaction.runTenant(organizationId, async () => {
          await this.creation.lock(organizationId);
          const backup = await this.backups.restorable(from, backupId, 'database');
          const described = databaseToRestore(backup, request);
          const created = await this.creation.create(
            context,
            into,
            described,
            { ...(serverId === undefined ? {} : { serverId }), backup },
            clock,
          );
          // Where the data comes from too: whoever reads its audit log sees where it went.
          await this.events.publish([
            backupEvent('backup_restore_requested', backup, resourceActor(context), clock(), {
              intoDatabaseId: created.stored.database.id,
              intoProjectId: into.projectId,
              intoEnvironmentId: into.environmentId,
            }),
          ]);
          return created;
        }),
      ),
    );
  }

  /**
   * The restore of a new database again, from the beginning: into the same volume when the last try
   * left nothing there, into another one otherwise. Runs in the caller's transaction. Returns what
   * its audit event says of it.
   */
  async again({ database, place, restore }: StoredDatabase, now: Date): Promise<RestoreAgain> {
    if (!restore) throw new Error('a database that waits for a backup has none');
    const { organizationId } = database;
    const backup = await this.backups.restorable({ organizationId }, restore.backupId, 'database');
    let { volumeId } = place;
    let detachedVolume: string | undefined;
    if (restore.soiled) {
      volumeId = uuidv7();
      // Its number is the operation's: a name in Docker is never used twice.
      const operation = database.operation + 1;
      const dockerName = dockerVolumeName(database.id, `${VOLUME_NAME}-${String(operation)}`);
      detachedVolume = setAside(VOLUME_NAME, now, operation);
      await this.store.replaceVolume(database, detachedVolume, { id: volumeId, dockerName }, now);
    }
    await this.creation.restore(database, volumeId, backup.id, now);
    return { backupId: backup.id, ...(detachedVolume ? { detachedVolume } : {}) };
  }

  private allowed<T>(
    context: SecurityContext,
    target: DatabaseTarget,
    work: () => Promise<T>,
  ): Promise<T> {
    const permission = 'deploy.run';
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, target);
        return work();
      },
      { permission, target },
    );
  }
}

export interface RestoreAgain {
  readonly backupId: string;
  /** What the volume of the last try is called since it was set aside. */
  readonly detachedVolume?: string;
}
