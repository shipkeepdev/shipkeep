import { Inject, Injectable } from '@nestjs/common';
import { type Actor, createEvent } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';

import { BACKUP_RECORD_STORE, type BackupRecordStore, type BackupRun } from './ports';

/**
 * The backups the control plane knows of (ADR 0037, section 8): a purge waits until a backup that
 * began after its request succeeded. That archive still holds the data and its request: a restore
 * of it brings the request back, and the purge runs again. Older archives keep the data until
 * retention removes them. The operator's command line records the backups, around each one (ADR
 * 0026): `backup started` before its dump, which answers the run's id, and `backup succeeded --run
 * <id>` once that run's archive is stored. A success marks its own run only. Each is audited as a
 * system event.
 */
@Injectable()
export class BackupRecords {
  constructor(
    @Inject(BACKUP_RECORD_STORE) private readonly store: BackupRecordStore,
    private readonly events: DomainEventBus,
  ) {}

  /** A backup begins: its run, started when the database says. */
  started(actor: Actor): Promise<BackupRun> {
    return this.store.transaction(async () => {
      const run = await this.store.started();
      await this.events.publish([event('backup.started', actor, run.id, run.startedAt)]);
      return run;
    });
  }

  /**
   * The archive of that run is stored: its start. Null, and nothing recorded, when the run is
   * unknown, marked already, or began more than a day ago.
   */
  succeeded(runId: string, actor: Actor): Promise<Date | null> {
    return this.store.transaction(async () => {
      const startedAt = await this.store.succeeded(runId);
      if (startedAt)
        await this.events.publish([event('backup.succeeded', actor, runId, startedAt)]);
      return startedAt;
    });
  }
}

function event(
  type: 'backup.started' | 'backup.succeeded',
  actor: Actor,
  runId: string,
  startedAt: Date,
) {
  return createEvent({
    type,
    actor,
    target: { type: 'backup', id: runId },
    payload: { startedAt: startedAt.toISOString() },
  });
}
