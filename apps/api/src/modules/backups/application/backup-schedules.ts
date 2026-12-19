import { Inject, Injectable } from '@nestjs/common';
import { type Actor, createEvent, NotFoundError, SYSTEM_ACTOR } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { beingReplaced, DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import { acceptsConnections, isUnderway } from '../../data/domain/database';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import {
  backupCron,
  backupKeep,
  type BackupSchedule,
  BackupScheduleProtectedError,
  ranJustNow,
  SCHEDULE_PATIENCE,
  skipReason,
} from '../domain/backup-schedule';

import { BackupAccess } from './backup-access';
import { BackupRequests, backupTargetMissing } from './backup-requests';
import { VolumeSchedules } from './volume-schedules';
import {
  type BackedUpDatabase,
  BACKUP_SCHEDULE_STORE,
  BACKUP_SCHEDULER,
  BACKUP_TARGET_STORE,
  BACKUP_TRANSACTION,
  type BackupScheduler,
  type BackupScheduleStore,
  type BackupTargetStore,
  type BackupTransaction,
} from './ports';

/**
 * When a database is backed up (ADR 0038, section 6, M5.2e). Setting the first schedule follows the
 * rule of a deployment, like the backups it asks for; changing or removing one takes the permission
 * to delete the database. Each due time makes one backup, or is
 * skipped and says why; what came due while the control plane was away is made up for by one.
 */
@Injectable()
export class BackupSchedules {
  constructor(
    @Inject(BACKUP_SCHEDULE_STORE) private readonly store: BackupScheduleStore,
    @Inject(BACKUP_SCHEDULER) private readonly scheduler: BackupScheduler,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    private readonly volumes: VolumeSchedules,
    private readonly requests: BackupRequests,
    private readonly access: BackupAccess,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Sets a database's schedule, or changes it. Refused without a backup target: a backup that never
   * runs must not look like one.
   */
  set(
    context: SecurityContext,
    path: BackedUpDatabase,
    input: {
      readonly cron: string;
      readonly keep?: number | undefined;
      /** Left out: as it is, or off for a new schedule. */
      readonly restoreTests?: boolean | undefined;
    },
    now = new Date(),
  ): Promise<void> {
    const cron = backupCron(input.cron, now);
    const keep = backupKeep(input.keep);
    return this.access.run(context, 'deploy.run', path, async () => {
      const { organizationId, projectId, environmentId, databaseId } = path;
      // One change of a database's schedule at a time, and none while it is deleted.
      await this.databases.lock(databaseId);
      const stored = await this.databases.find(path, databaseId);
      if (!stored) throw new NotFoundError('database');
      // The last target is not removed meanwhile.
      await this.targets.lock(organizationId);
      if (!(await this.targets.list(organizationId)).some(({ isDefault }) => isDefault))
        throw backupTargetMissing();
      const current = await this.store.of({ databaseId });
      const tested = current?.restoreTestsSince ?? null;
      const restoreTests = input.restoreTests ?? tested !== null;
      const sameTimes = current?.cron === cron && current.keep === keep;
      if (sameTimes && (tested !== null) === restoreTests) return;
      if (current) await this.assertProtected(context, path);
      const schedule: BackupSchedule = {
        lastRunAt: null,
        skippedAt: null,
        skipReason: null,
        createdAt: now,
        ...current,
        id: current?.id ?? uuidv7(),
        organizationId,
        projectId,
        environmentId,
        databaseId,
        volumeId: null,
        pause: false,
        cron,
        keep,
        restoreTestsSince: restoreTests ? (tested ?? now) : null,
        // What a backup is late from: its times, not what is done with it afterwards.
        setAt: sameTimes ? current.setAt : now,
      };
      const { setAt, restoreTestsSince } = schedule;
      if (current) await this.store.change(current.id, { cron, keep, restoreTestsSince, setAt });
      else await this.store.insert(schedule);
      await this.scheduler.start(schedule);
      await this.publish('set', schedule, stored.database.name, resourceActor(context), now, {
        cron,
        keep,
        restoreTests,
        ...(current
          ? {
              previousCron: current.cron,
              previousKeep: current.keep,
              previousRestoreTests: tested !== null,
            }
          : {}),
      });
    });
  }

  /** Removes a database's schedule. Its backups stay, and no other schedule ever counts them. */
  remove(context: SecurityContext, path: BackedUpDatabase, now = new Date()): Promise<void> {
    return this.access.run(context, 'deploy.run', path, async () => {
      await this.databases.lock(path.databaseId);
      const stored = await this.databases.find(path, path.databaseId);
      const schedule = stored && (await this.store.of({ databaseId: path.databaseId }));
      if (!schedule) throw new NotFoundError('backup_schedule');
      await this.assertProtected(context, path);
      await this.store.remove(schedule.id);
      await this.scheduler.stop(schedule.id);
      const { cron, keep } = schedule;
      const actor = resourceActor(context);
      await this.publish('removed', schedule, stored.database.name, actor, now, { cron, keep });
    });
  }

  /** See `BackupScheduleProtectedError`. */
  private async assertProtected(context: SecurityContext, path: BackedUpDatabase): Promise<void> {
    if (!(await this.access.allows(context, 'database.delete', path)))
      throw new BackupScheduleProtectedError();
  }

  /**
   * One due time of a schedule. `again`: an operation of its database is under way, and the run is
   * to be tried again in a minute, `waited` minutes having passed. `gone`: there is no such schedule
   * any more. An organization that is suspended keeps its scheduled backups (ADR 0038, section 8).
   */
  run(
    organizationId: string,
    id: string,
    waited = 0,
    now = new Date(),
  ): Promise<'done' | 'again' | 'gone'> {
    return this.transaction.runTenant(organizationId, async () => {
      const found = await this.store.find(id);
      if (!found) return 'gone';
      if (found.volumeId) return this.volumes.run(found, waited, now);
      const { databaseId } = found;
      if (!databaseId) return 'gone';
      await this.databases.lock(databaseId);
      const schedule = await this.store.lock(id);
      const stored = await this.databases.byId(databaseId);
      if (!schedule || !stored) return 'gone';
      if (ranJustNow(schedule, now)) return 'done';
      const { state, name } = stored.database;
      const changing = isUnderway(state) && !acceptsConnections(state);
      if ((changing || beingReplaced(stored)) && waited < SCHEDULE_PATIENCE) return 'again';
      const { projectId, environmentId } = schedule;
      const path = { organizationId, projectId, environmentId, databaseId };
      try {
        await this.requests.record(path, { actor: SYSTEM_ACTOR, scheduleId: id }, now);
        await this.store.change(id, { lastRunAt: now, skippedAt: null, skipReason: null });
      } catch (error: unknown) {
        // Refused before anything was written: said, where a person would be.
        const reason = skipReason(error);
        if (!reason) throw error;
        await this.store.change(id, { lastRunAt: now, skippedAt: now, skipReason: reason });
        await this.publish('skipped', schedule, name, SYSTEM_ACTOR, now, { reason });
      }
      return 'done';
    });
  }

  private publish(
    what: 'set' | 'removed' | 'skipped',
    schedule: BackupSchedule,
    name: string,
    actor: Actor,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const { id, organizationId, projectId, environmentId } = schedule;
    const databaseId = schedule.databaseId ?? id;
    return this.events.publish([
      createEvent({
        type: what === 'skipped' ? 'database.backup_skipped' : `database.backup_schedule_${what}`,
        organizationId,
        actor,
        target: { type: 'database', id: databaseId },
        payload: { projectId, environmentId, databaseId, name, scheduleId: id, ...payload },
        occurredAt: now,
      }),
    ]);
  }
}
