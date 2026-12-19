import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { assertCancellable, type Backup } from '../domain/backup';

import { BackupAccess } from './backup-access';
import { backupEvent, BackupRequests } from './backup-requests';
import {
  type BackedUpDatabase,
  BACKUP_STORE,
  BACKUP_WAKER,
  type BackupStore,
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
    @Inject(BACKUP_WAKER) private readonly waker: BackupWaker,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    private readonly requests: BackupRequests,
    private readonly access: BackupAccess,
    private readonly events: DomainEventBus,
  ) {}

  /** Records a backup of a running database and answers at once: its server makes it afterwards. */
  create(context: SecurityContext, path: BackedUpDatabase, now = new Date()): Promise<Backup> {
    return this.access.run(context, 'deploy.run', path, () =>
      this.requests.record(path, { actor: resourceActor(context) }, now),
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
  ): Promise<Backup> {
    return this.access.run(context, 'deploy.run', path, async () => {
      found(await this.store.find(path, id));
      const backup = found(await this.store.lock(id));
      assertCancellable(backup);
      if (backup.cancelledAt) return backup;
      await this.store.change(id, { cancelledAt: now }, now);
      await this.events.publish([
        backupEvent('backup_cancel_requested', backup, resourceActor(context), now),
      ]);
      await this.waker.wake(path.organizationId, id);
      return { ...backup, cancelledAt: now, updatedAt: now };
    });
  }

  get(context: SecurityContext, path: BackedUpDatabase, id: string): Promise<Backup> {
    return this.access.run(context, 'environment.read', path, async () =>
      found(await this.store.find(path, id)),
    );
  }

  list(context: SecurityContext, path: BackedUpDatabase): Promise<Backup[]> {
    return this.access.run(context, 'environment.read', path, async () => {
      if (!(await this.databases.find(path, path.databaseId))) throw new NotFoundError('database');
      return this.store.list(path, MAX_LISTED);
    });
  }
}

function found(backup: Backup | undefined): Backup {
  if (!backup) throw new NotFoundError('backup');
  return backup;
}
