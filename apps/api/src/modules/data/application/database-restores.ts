import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, NotFoundError, type Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { backupEvent } from '../../backups/application/backup-requests';
import { BackupRestores } from '../../backups/application/backup-restores';
import {
  type BackedUpDatabase,
  type BackedUpEnvironment,
  BACKUP_STORE,
  type BackupStore,
} from '../../backups/application/ports';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { DatabaseApplications } from '../../deployments/application/database-applications';
import type { LeftBehind } from '../../deployments/domain/databases';
import { dockerVolumeName } from '../../deployments/domain/volumes';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  copyRunning,
  databaseBusy,
  databaseContainer,
  type DatabaseRequest,
  type DatabaseTarget,
  isUnderway,
  VOLUME_NAME,
} from '../domain/database';
import { databaseToRestore, restoredVolume, setAsideData } from '../domain/database-restore';

import { DatabaseCreation } from './database-creation';
import {
  DATABASE_PLACES,
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  DATABASE_WAKER,
  type DatabasePlaces,
  type DatabaseStore,
  type DatabaseTransaction,
  type DatabaseWaker,
  restoringInPlace,
  type StoredDatabase,
  unrestored,
} from './ports';

/** Where a person restores a backup, and as what. What is left out is as the backed up one was. */
export type RestoreRequest = Omit<DatabaseRequest, 'engine'> & {
  readonly projectId?: string;
  readonly environmentId?: string;
  readonly serverId?: string;
};

/**
 * Restores of backups (ADR 0038, section 7). Into a new database, nothing is replaced, so nothing is
 * confirmed. It needs `deploy.run` where the database is created, and in the environment the backup
 * comes from: with a right to read there alone, a developer could otherwise read the data of
 * production in a database of their own.
 */
@Injectable()
export class DatabaseRestores {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_TRANSACTION) private readonly transaction: DatabaseTransaction,
    @Inject(DATABASE_PLACES) private readonly places: DatabasePlaces,
    @Inject(DATABASE_WAKER) private readonly waker: DatabaseWaker,
    private readonly creation: DatabaseCreation,
    private readonly confirmations: ConfirmationVerifier,
    private readonly backups: BackupRestores,
    private readonly applications: DatabaseApplications,
    @Inject(BACKUP_STORE) private readonly copies: Pick<BackupStore, 'underway'>,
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
    return this.allowed(context, 'deploy.run', from, () =>
      this.allowed(context, 'deploy.run', into, () =>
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
   * Restores one of its own backups in place of a database, on its server or on another (ADR 0038,
   * section 7): beside it first, then instead of it. What it holds now is kept, on a volume of its
   * own. On the confirmation of its name, like a deletion, since its applications lose what was
   * written since the backup. Refused, with the confirmation unspent, when the server has no room
   * for both, and when applications could not follow the database there, until the person names
   * them in `leavingBehind`.
   */
  inPlace(
    context: SecurityContext,
    { databaseId, ...target }: BackedUpDatabase,
    backupId: string,
    {
      confirmation,
      serverId,
      leavingBehind = [],
    }: {
      readonly confirmation: Secret;
      readonly serverId?: string;
      readonly leavingBehind?: readonly string[];
    },
    clock = () => new Date(),
  ): Promise<StoredDatabase> {
    const { organizationId } = target;
    return this.allowed(context, 'database.delete', target, () =>
      this.transaction.runTenant(organizationId, async () => {
        await this.creation.lock(organizationId);
        await this.store.lock(databaseId);
        const stored = await this.store.find(target, databaseId);
        if (!stored) throw new NotFoundError('database');
        const { database, place: current } = stored;
        assertReplaceable(stored);
        // One that waits to try again would meet the switch.
        if (await this.copies.underway({ databaseId })) throw copyRunning();
        const backup = await this.backups.restorable(
          { ...target, databaseId },
          backupId,
          'database',
        );
        const now = clock();
        const wanted = serverId ?? (current.nodeRemoved ? undefined : current.nodeId);
        const { server, give } = await this.creation
          .choose(database, wanted, now)
          .catch(withRoomForBoth);
        const id = uuidv7();
        const name = id.slice(-12);
        const place = {
          allocationId: uuidv7(),
          nodeId: server.id,
          nodeName: server.name,
          nodeRemoved: false,
          container: databaseContainer(database, name),
          volumeId: uuidv7(),
          volume: dockerVolumeName(databaseId, `r${name}`),
          volumeMade: false,
        };
        await this.places.beside(database, place, restoredVolume({ id, createdAt: now }), now);
        await give(place.allocationId);
        // From the place as it is now recorded, which nothing has used yet.
        const left = await this.applications.leftBehind(database, place, now);
        assertTold(left, leavingBehind);
        const confirmationId = await this.confirmations.consume(
          confirmation,
          { organizationId, action: 'database.restore', target: databaseId },
          context.userId,
          now,
        );
        const { allocationId, volumeId } = place;
        const restore = await this.creation.restore(database, volumeId, backupId, now, {
          id,
          allocationId,
        });
        await this.events.publish([
          backupEvent('restore_requested', backup, resourceActor(context), now, {
            inPlace: true,
            fromNodeId: current.nodeId,
            nodeId: server.id,
            confirmationId,
            ...(left.length ? { leavingBehind: left.map(({ name }) => name).join(', ') } : {}),
          }),
        ]);
        await this.waker.wake(organizationId, databaseId);
        return { ...stored, restore };
      }),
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
      detachedVolume = setAsideData(database.name, now, operation);
      await this.store.replaceVolume(database, detachedVolume, { id: volumeId, dockerName }, now);
    }
    await this.creation.restore(database, volumeId, backup.id, now);
    return { backupId: backup.id, ...(detachedVolume ? { detachedVolume } : {}) };
  }

  private allowed<T>(
    context: SecurityContext,
    permission: 'deploy.run' | 'database.delete',
    target: DatabaseTarget,
    work: () => Promise<T>,
  ): Promise<T> {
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

/** Nothing else changes it, and it holds its own data: one whose first restore failed is started. */
function assertReplaceable(stored: StoredDatabase): void {
  const { state } = stored.database;
  if (isUnderway(state) || restoringInPlace(stored)) throw databaseBusy(state);
  if (unrestored(stored))
    throw new ConflictError(
      'database_unrestored',
      'This database does not hold the backup it was created from yet: start it, which restores that one again.',
    );
}

/**
 * The applications that would lose the database: the person has to name each of them, and no other,
 * so that nobody learns it once it is done.
 */
function assertTold(left: readonly LeftBehind[], told: readonly string[]): void {
  if (left.length === new Set(told).size && left.every(({ id }) => told.includes(id))) return;
  throw new ConflictError(
    'applications_left_behind',
    left.length
      ? `These applications cannot follow the database there, and would not reach it: ${left.map(({ name, message }) => `${name} (${message})`).join(', ')}`
      : 'Every application can follow the database there: name none of them.',
    { applications: left },
  );
}

/** Why no server takes the restored data, said for someone who sees the database run there. */
function withRoomForBoth(error: unknown): never {
  if (error instanceof ConflictError && error.code === 'database_not_placed')
    throw new ConflictError(
      error.code,
      `The data there is now stays until the restored one serves, so both need their room. ${error.message}`,
    );
  throw error;
}

export interface RestoreAgain {
  readonly backupId: string;
  /** What the volume of the last try is called since it was set aside. */
  readonly detachedVolume?: string;
}
