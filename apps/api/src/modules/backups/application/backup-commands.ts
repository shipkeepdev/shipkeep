import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, NotFoundError, type Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { assertCancellable, type Backup } from '../domain/backup';
import type { BackupRetention } from '../domain/backup-target';
import { backupRestoring } from '../domain/restore';
import type { RestoreTest } from '../domain/restore-test';

import { BackupAccess } from './backup-access';
import { BackupRemovals } from './backup-removals';
import { backupEvent, BackupRequests } from './backup-requests';
import {
  type BackedUpDatabase,
  type BackedUpEnvironment,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_WAKER,
  type BackupPlace,
  type BackupStore,
  type BackupTargetStore,
  type BackupWaker,
  RESTORE_STORE,
  RESTORE_TEST_STORE,
  type RestoreStore,
  type RestoreTestStore,
} from './ports';

/** The backups one answer lists: the last ones. */
const MAX_LISTED = 100;

/** A backup as it is read, with who removes it: null once its target is gone. And its test. */
export interface BackupView extends Backup {
  readonly retention: BackupRetention | null;
  readonly restoreTest: RestoreTest | null;
}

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
    @Inject(BACKUP_WAKER) private readonly waker: BackupWaker,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(RESTORE_STORE) private readonly restores: Pick<RestoreStore, 'reads'>,
    @Inject(RESTORE_TEST_STORE) private readonly tests: Pick<RestoreTestStore, 'of'>,
    private readonly requests: BackupRequests,
    private readonly removals: BackupRemovals,
    private readonly confirmations: ConfirmationVerifier,
    private readonly access: BackupAccess,
    private readonly events: DomainEventBus,
  ) {}

  /** Records a backup of a running database and answers at once: its server makes it afterwards. */
  create(context: SecurityContext, path: BackedUpDatabase, now = new Date()): Promise<BackupView> {
    return this.access.run(context, 'deploy.run', path, async () =>
      this.view(await this.requests.record(path, { actor: resourceActor(context) }, now)),
    );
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
  ): Promise<BackupView> {
    return this.access.run(context, 'deploy.run', path, async () => {
      found(await this.store.find(path, id));
      const backup = found(await this.store.lock(id));
      assertCancellable(backup);
      if (backup.cancelledAt) return this.view(backup);
      await this.store.change(id, { cancelledAt: now }, now);
      await this.events.publish([
        backupEvent('backup_cancel_requested', backup, resourceActor(context), now),
      ]);
      await this.waker.wake(path.organizationId, id);
      return this.view({ ...backup, cancelledAt: now, updatedAt: now });
    });
  }

  get(context: SecurityContext, path: BackedUpDatabase, id: string): Promise<BackupView> {
    return this.access.run(context, 'environment.read', path, async () =>
      this.view(found(await this.store.find(path, id))),
    );
  }

  /**
   * Those of a database, of a whole environment, or of its deleted databases alone (null), the
   * latest first. `truncated` says that there are older ones.
   */
  list(
    context: SecurityContext,
    path: BackupPlace,
  ): Promise<{ items: BackupView[]; truncated: boolean }> {
    const { organizationId, projectId, environmentId, databaseId } = path;
    const environment = { organizationId, projectId, environmentId };
    return this.access.run(context, 'environment.read', environment, async () => {
      if (typeof databaseId === 'string' && !(await this.databases.find(environment, databaseId)))
        throw new NotFoundError('database');
      const found = await this.store.list(path, MAX_LISTED + 1);
      return {
        items: await this.views(organizationId, found.slice(0, MAX_LISTED)),
        truncated: found.length > MAX_LISTED,
      };
    });
  }

  /**
   * Removes a backup that has ended, with the confirmation of its database's typed name: its
   * archive can then be restored no more. Whoever may delete a database may delete its copies.
   */
  remove(
    context: SecurityContext,
    path: BackedUpEnvironment,
    id: string,
    confirmation: Secret,
    now = new Date(),
  ): Promise<void> {
    return this.access.run(context, 'database.delete', path, async () => {
      found(await this.store.find(path, id));
      const backup = found(await this.store.lock(id));
      if (backup.deletedAt) throw new NotFoundError('backup');
      if (!backup.endedAt)
        throw new ConflictError(
          'backup_running',
          'This backup is under way: cancel it, then delete it once it has ended.',
        );
      if (await this.restores.reads(id)) throw backupRestoring();
      const confirmationId = await this.confirmations.consume(
        confirmation,
        { organizationId: path.organizationId, action: 'backup.delete', target: id },
        context.userId,
        now,
      );
      await this.removals.remove(backup, resourceActor(context), now, {
        reason: 'requested',
        confirmationId,
      });
    });
  }

  private async view(backup: Backup): Promise<BackupView> {
    const [view] = await this.views(backup.organizationId, [backup]);
    return view;
  }

  private async views(organizationId: string, backups: readonly Backup[]): Promise<BackupView[]> {
    const targets = new Map(
      (await this.targets.list(organizationId)).map(({ id, retention }) => [id, retention]),
    );
    const tests = await this.tests.of(backups.map(({ id }) => id));
    return backups.map((backup) => ({
      ...backup,
      retention: targets.get(backup.targetId ?? '') ?? null,
      restoreTest: tests.get(backup.id) ?? null,
    }));
  }
}

function found(backup: Backup | undefined): Backup {
  if (!backup) throw new NotFoundError('backup');
  return backup;
}
