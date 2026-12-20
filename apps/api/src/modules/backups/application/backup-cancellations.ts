import { Inject, Injectable } from '@nestjs/common';
import type { Actor } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { type Backup, COPYING } from '../domain/backup';

import { backupEvent } from './backup-requests';
import {
  BACKUP_ACTIONS,
  BACKUP_STORE,
  BACKUP_WAKER,
  type BackedUpDatabase,
  type BackupActions,
  type BackupStore,
  type BackupWaker,
} from './ports';

/** Gives up a backup: one that a person cancels, or one that a leaked password cannot wait for. */
@Injectable()
export class BackupCancellations {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    @Inject(BACKUP_WAKER) private readonly waker: BackupWaker,
    @Inject(BACKUP_ACTIONS) private readonly actions: Pick<BackupActions, 'cancel'>,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Gives up a backup that the caller has locked, once. Its server is told to stop, and gets no more
   * addresses: one that hears nothing ends once those it has lapsed.
   */
  async giveUp(backup: Backup, actor: Actor, now: Date): Promise<Backup> {
    if (backup.cancelledAt) return backup;
    const { id, organizationId, actionId } = backup;
    await this.store.change(id, { cancelledAt: now }, now);
    if (actionId !== null) await this.actions.cancel(organizationId, actionId, now);
    await this.events.publish([backupEvent('backup_cancel_requested', backup, actor, now)]);
    await this.waker.wake(organizationId, id);
    return { ...backup, cancelledAt: now, updatedAt: now };
  }

  /** The same for the one that reads that database now, if any. */
  async giveUpOf(database: BackedUpDatabase, actor: Actor, now: Date): Promise<void> {
    const last = await this.store.list(database, 10);
    const reading = last.find(({ endedAt, state }) => endedAt === null && COPYING.includes(state));
    const backup = reading && (await this.store.lock(reading.id));
    if (backup && COPYING.includes(backup.state)) await this.giveUp(backup, actor, now);
  }
}
