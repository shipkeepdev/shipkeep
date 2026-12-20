import { Inject, Injectable } from '@nestjs/common';
import { type Actor, SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ExternalOperations } from '../../operations/application/external-operations';
import type { Backup } from '../domain/backup';

import { backupEvent } from './backup-requests';
import {
  BACKUP_SCHEDULE_STORE,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_WAKER,
  type BackupScheduleStore,
  type BackupStore,
  type BackupTargetStore,
  type BackupWaker,
  RESTORE_STORE,
  type RestoreStore,
} from './ports';

/** The most backups one success removes. The next success removes the others. */
const MAX_AT_ONCE = 20;

/**
 * Removes backups (ADR 0038, section 6): the old ones of a schedule, and those a person removes. In
 * the caller's transaction, the backup is hidden and the operation that removes its archive is
 * recorded (`backup_removal`, ADR 0036), which goes on until the storage lets it.
 */
@Injectable()
export class BackupRemovals {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    @Inject(BACKUP_SCHEDULE_STORE) private readonly schedules: BackupScheduleStore,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_WAKER) private readonly waker: BackupWaker,
    @Inject(RESTORE_STORE) private readonly restores: Pick<RestoreStore, 'reads'>,
    private readonly operations: ExternalOperations,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Keeps the latest good backups of a schedule, as many as it says. Only when another one has just
   * succeeded: nothing is removed while backups fail, nor when the schedule changes. That one is
   * among those kept, so the last good backup of the database never goes, nor does one that a
   * person asked for. One that a restore reads stays until the next success.
   */
  async retain(scheduleId: string, now: Date): Promise<void> {
    const schedule = await this.schedules.find(scheduleId);
    if (!schedule) return;
    for (const old of await this.store.beyond(scheduleId, schedule.keep, MAX_AT_ONCE)) {
      // A restore locks its backup before it is recorded: from here on, none starts.
      await this.store.lock(old.id);
      if (await this.restores.reads(old.id)) continue;
      await this.remove(old, SYSTEM_ACTOR, now, { reason: 'retention', keep: schedule.keep });
    }
  }

  /**
   * Removes one that has ended. Its archive stays when its target is gone, or leaves the removal of
   * old backups to its bucket: only the entry goes then.
   */
  async remove(
    backup: Backup,
    actor: Actor,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const { id, organizationId, targetId, objectKey, state } = backup;
    const target = targetId ? await this.targets.find(organizationId, targetId) : undefined;
    const archive =
      state !== 'succeeded' ? 'none' : target?.retention === 'shipkeep' ? 'removing' : 'left';
    const operationId =
      archive === 'removing'
        ? await this.operations.begin(
            {
              organizationId,
              kind: 'backup_removal',
              applicationId: null,
              intent: { backupId: id, targetId, objectKey },
            },
            now,
          )
        : null;
    await this.store.change(id, { deletedAt: now, operationId }, now);
    await this.events.publish([
      backupEvent('backup_deleted', backup, actor, now, {
        targetId,
        ...(state === 'succeeded' ? { objectKey } : {}),
        archive,
        ...payload,
      }),
    ]);
    // At once, rather than when recovery comes round.
    if (operationId) await this.waker.wake(organizationId, id);
  }
}
