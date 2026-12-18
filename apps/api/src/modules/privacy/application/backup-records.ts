import { Inject, Injectable } from '@nestjs/common';
import { type Actor, createEvent } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';

import { BACKUP_RECORD_STORE, type BackupRecordStore } from './ports';

/**
 * The backups the control plane knows of (ADR 0037, section 8): a purge waits until a backup that
 * began after its request succeeded, so that no archive a restore may use holds what it erased.
 * The operator's command line records them, around each backup (ADR 0026): `backup started` before
 * its dump, `backup succeeded` once its archive is stored. Each is audited as a system event.
 */
@Injectable()
export class BackupRecords {
  constructor(
    @Inject(BACKUP_RECORD_STORE) private readonly store: BackupRecordStore,
    private readonly events: DomainEventBus,
  ) {}

  /** A backup begins; answers when, as the database tells it. */
  started(actor: Actor): Promise<Date> {
    return this.store.transaction(async () => {
      const startedAt = await this.store.started();
      await this.events.publish([event('backup.started', actor, startedAt)]);
      return startedAt;
    });
  }

  /**
   * A backup's archive is stored: the oldest run of the last day not marked yet, whose start it
   * answers. Null, and nothing recorded, when no run began in the last day.
   */
  succeeded(actor: Actor): Promise<Date | null> {
    return this.store.transaction(async () => {
      const startedAt = await this.store.succeeded();
      if (startedAt) await this.events.publish([event('backup.succeeded', actor, startedAt)]);
      return startedAt;
    });
  }
}

function event(type: 'backup.started' | 'backup.succeeded', actor: Actor, startedAt: Date) {
  return createEvent({
    type,
    actor,
    target: { type: 'backup', id: startedAt.toISOString() },
    payload: { startedAt: startedAt.toISOString() },
  });
}
