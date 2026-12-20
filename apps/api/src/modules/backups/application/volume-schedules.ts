import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { createEvent, type DomainEvent, isDomainError, SYSTEM_ACTOR } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  DEPLOYMENT_STORE,
  type DeploymentStore,
  PIPELINE_STORE,
  type PipelineStore,
  VOLUME_STORE,
  type VolumeStore,
} from '../../deployments/application/ports';
import {
  backupCron,
  backupKeep,
  type BackupSchedule,
  keepsSchedule,
  ranJustNow,
  SCHEDULE_PATIENCE,
  skipReason,
} from '../domain/backup-schedule';

import { BackupRequests } from './backup-requests';
import { BackupSources } from './backup-sources';
import {
  BACKUP_SCHEDULE_STORE,
  BACKUP_SCHEDULER,
  type BackupScheduler,
  type BackupScheduleStore,
} from './ports';

/** What `volumes[].backup` asks for. */
type Wanted = Pick<BackupSchedule, 'cron' | 'keep' | 'pause'>;

/**
 * When the volumes of applications are backed up (ADR 0038, section 6): as `volumes[].backup` says
 * in the release that serves. The schedules follow it in the transaction that makes it serve, and go
 * once nothing mounts the volume. No person sets one here: the configuration does.
 */
@Injectable()
export class VolumeSchedules implements OnModuleInit {
  private readonly logger = new Logger(VolumeSchedules.name);

  constructor(
    @Inject(BACKUP_SCHEDULE_STORE) private readonly store: BackupScheduleStore,
    @Inject(BACKUP_SCHEDULER) private readonly scheduler: BackupScheduler,
    @Inject(VOLUME_STORE) private readonly volumes: VolumeStore,
    @Inject(DEPLOYMENT_STORE) private readonly deployments: Pick<DeploymentStore, 'byId'>,
    @Inject(PIPELINE_STORE) private readonly pipeline: Pick<PipelineStore, 'release'>,
    private readonly sources: BackupSources,
    private readonly requests: BackupRequests,
    private readonly events: DomainEventBus,
  ) {}

  onModuleInit(): void {
    this.events.subscribe((event) => this.onEvent(event));
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    const { type, organizationId, target, payload, occurredAt: now } = event;
    if (!organizationId) return;
    if (type === 'volume.detached') return this.follow(organizationId, target.id, undefined, now);
    const { to, applicationId } = payload;
    if (type !== 'deployment.advanced' || to !== 'succeeded' || typeof applicationId !== 'string')
      return;
    const deployment = await this.deployments.byId(target.id);
    const release = deployment && (await this.pipeline.release(deployment.releaseId));
    if (!release) return;
    await this.reconcile(organizationId, applicationId, release.config, now);
  }

  /** Each volume the application runs on gets the schedule `config` gives it, and a detached one none. */
  async reconcile(
    organizationId: string,
    applicationId: string,
    config: ShipkeepConfig,
    now: Date,
  ): Promise<void> {
    for (const { id, name, detachedAt } of await this.volumes.ofApplication(applicationId)) {
      const wanted = detachedAt ? undefined : this.wanted(config, name, now);
      await this.follow(organizationId, id, wanted, now);
    }
  }

  /** Undefined too for a schedule of an older release that could not be set today. */
  private wanted(config: ShipkeepConfig, name: string, now: Date): Wanted | undefined {
    const backup = config.volumes?.find((volume) => volume.name === name)?.backup;
    if (!backup) return undefined;
    try {
      const cron = backupCron(backup.schedule, now);
      return { cron, keep: backupKeep(backup.keep), pause: backup.pause ?? false };
    } catch (error: unknown) {
      if (!isDomainError(error)) throw error;
      this.logger.warn({ volume: name }, 'a volume has no valid backup schedule any more');
      return undefined;
    }
  }

  /** Makes the schedule of a volume what the configuration says (`keepsSchedule`). */
  private async follow(
    organizationId: string,
    volumeId: string,
    wanted: Wanted | undefined,
    now: Date,
  ): Promise<void> {
    const current = await this.store.of({ volumeId });
    if (current && wanted && keepsSchedule(current, wanted)) {
      if (current.keep === wanted.keep && current.pause === wanted.pause) return;
      await this.store.change(current.id, { ...wanted, setAt: now });
      return this.publish('backup_schedule_set', { ...current, ...wanted }, now, {
        ...wanted,
        previousKeep: current.keep,
      });
    }
    if (current) {
      await this.store.remove(current.id);
      await this.scheduler.stop(current.id);
      if (!wanted) {
        const { cron, keep } = current;
        return this.publish('backup_schedule_removed', current, now, { cron, keep });
      }
    }
    if (!wanted) return;
    const volume = await this.volumes.find(organizationId, volumeId);
    if (!volume) return;
    const schedule: BackupSchedule = {
      ...wanted,
      id: uuidv7(),
      organizationId,
      projectId: volume.project.id,
      environmentId: volume.environment.id,
      databaseId: null,
      volumeId,
      restoreTestsSince: null,
      lastRunAt: null,
      skippedAt: null,
      skipReason: null,
      createdAt: now,
      setAt: now,
    };
    await this.store.insert(schedule);
    await this.scheduler.start(schedule);
    await this.publish('backup_schedule_set', schedule, now, {
      ...wanted,
      // Nothing counts the backups of the previous one any more: they stay.
      ...(current ? { previousCron: current.cron, previousKeep: current.keep } : {}),
    });
  }

  /** One due time of a volume's schedule, as `BackupSchedules.run` says. */
  async run(found: BackupSchedule, waited: number, now: Date): Promise<'done' | 'again' | 'gone'> {
    const { organizationId, projectId, environmentId, id, volumeId } = found;
    if (!volumeId) return 'gone';
    const path = { organizationId, projectId, environmentId, volumeId };
    const locked = await this.volumes.lock(path, volumeId);
    const schedule = await this.store.lock(id);
    if (!locked || !schedule) return 'gone';
    if (ranJustNow(schedule, now)) return 'done';
    const { pause } = schedule;
    if (pause && waited < SCHEDULE_PATIENCE && (await this.sources.deploying(locked.volume)))
      return 'again';
    try {
      await this.requests.recordVolume(path, { actor: SYSTEM_ACTOR, scheduleId: id, pause }, now);
      await this.store.change(id, { lastRunAt: now, skippedAt: null, skipReason: null });
    } catch (error: unknown) {
      // Refused before anything was written: said, where a person would be.
      const reason = skipReason(error);
      if (!reason) throw error;
      await this.store.change(id, { lastRunAt: now, skippedAt: now, skipReason: reason });
      await this.publish('backup_skipped', schedule, now, { reason });
    }
    return 'done';
  }

  private publish(
    what: 'backup_schedule_set' | 'backup_schedule_removed' | 'backup_skipped',
    schedule: BackupSchedule,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const { id, organizationId, projectId, environmentId, volumeId } = schedule;
    return this.events.publish([
      createEvent({
        type: `volume.${what}`,
        organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'volume', id: volumeId ?? id },
        payload: { projectId, environmentId, volumeId, scheduleId: id, ...payload },
        occurredAt: now,
      }),
    ]);
  }
}
