import { Inject, Injectable } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { type Actor, createEvent } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { MAX_NODE_VOLUMES } from '../../fleet/domain/node-volumes';
import {
  claimVolumes,
  declaredSizes,
  dockerVolumeName,
  namedVolumes,
  type OwnedVolume,
  type RestoredVolume,
  type StoredVolume,
  withRestored,
} from '../domain/volumes';

import {
  type NewVolume,
  type PipelineApplication,
  VOLUME_STORE,
  type VolumeFilter,
  type VolumeStore,
} from './ports';

type Owner = Omit<PipelineApplication, 'name' | 'repository'>;

/** Volumes of an organization, or of an environment, listed at most. */
const LISTED_VOLUMES = 200;

/**
 * The volumes of applications (ADR 0038, section 1): recorded and attached before a release
 * mounts them, detached once nothing does, never deleted here (VolumeCommands does). Each change
 * is audited. Every method runs inside the caller's tenant transaction.
 */
@Injectable()
export class ApplicationVolumes {
  constructor(
    @Inject(VOLUME_STORE) private readonly store: VolumeStore,
    private readonly events: DomainEventBus,
  ) {}

  /** Those of the application, as a deployment that restores some sees them (`withRestored`). */
  async of(
    applicationId: string,
    restoring: readonly RestoredVolume[] = [],
  ): Promise<StoredVolume[]> {
    return withRestored(await this.store.ofApplication(applicationId), restoring);
  }

  /** Those of the organization or an environment, or every one of a server, the fullest first. */
  async ofOrganization(
    organizationId: string,
    filter: VolumeFilter,
  ): Promise<{ items: OwnedVolume[]; truncated: boolean }> {
    const limit = filter.nodeId === undefined ? LISTED_VOLUMES : MAX_NODE_VOLUMES;
    const found = await this.store.ofOrganization(organizationId, filter, limit + 1);
    return { items: found.slice(0, limit), truncated: found.length > limit };
  }

  /** Records the release's volumes on its server, before Docker makes them or mounts them. */
  async claim(
    application: Owner,
    config: ShipkeepConfig,
    nodeId: string,
    actor: Actor,
    now: Date,
    restoring: readonly RestoredVolume[] = [],
  ): Promise<void> {
    await this.store.lockOfApplication(application.id);
    const { create, attach } = claimVolumes(
      config,
      await this.of(application.id, restoring),
      nodeId,
      now,
    );
    const sizes = declaredSizes(config);
    const created = create.map((name) => ({
      id: uuidv7(),
      name,
      nodeId,
      dockerName: dockerVolumeName(application.id, name),
      sizeBytes: sizes.get(name) ?? 0,
    }));
    await this.store.create(application, created, now);
    await this.store.attach(
      attach.map((volume) => volume.id),
      now,
    );
    await this.publish('volume.created', application, created, actor, now);
    await this.publish('volume.attached', application, attach, actor, now);
  }

  /**
   * Gives the application's volumes the sizes the release declares (ADR 0038, section 9), in the
   * transaction that places it: its server then keeps that room. Nothing moves and nothing is
   * bounded, so a deployment that fails later leaves the size it asked for.
   */
  async resize(application: Owner, config: ShipkeepConfig, actor: Actor, now: Date): Promise<void> {
    const sizes = declaredSizes(config);
    for (const volume of await this.store.ofApplication(application.id)) {
      const sizeBytes = sizes.get(volume.name);
      if (sizeBytes === undefined || sizeBytes === volume.sizeBytes) continue;
      await this.store.resize(volume.id, sizeBytes, now);
      await this.publish('volume.resized', application, [volume], actor, now, {
        from: volume.sizeBytes,
        to: sizeBytes,
      });
    }
  }

  /**
   * Records that the server of the release has its volumes: one of them missing there later took
   * its data with it, and is never replaced by an empty one.
   */
  async made(
    application: Owner,
    config: ShipkeepConfig,
    actor: Actor,
    now: Date,
    restoring: readonly RestoredVolume[] = [],
  ): Promise<void> {
    const made = namedVolumes(config, await this.of(application.id, restoring)).filter(
      (volume) => volume.madeAt === null,
    );
    await this.store.made(
      made.map((volume) => volume.id),
      now,
    );
    await this.publish('volume.made', application, made, actor, now);
  }

  /** Records volumes that a restore fills, beside those the application has. */
  async add(
    application: Owner,
    volumes: readonly NewVolume[],
    actor: Actor,
    now: Date,
  ): Promise<void> {
    await this.store.create(application, volumes, now);
    await this.publish('volume.created', application, volumes, actor, now);
  }

  /** Detaches those of these volumes that the application did not take: their data stays. */
  async abandon(
    application: Owner,
    ids: readonly string[],
    actor: Actor,
    now: Date,
  ): Promise<void> {
    const left = (await this.store.ofApplication(application.id)).filter(
      (volume) => volume.detachedAt === null && ids.includes(volume.id),
    );
    await this.store.detach(
      left.map((volume) => volume.id),
      now,
    );
    await this.publish('volume.detached', application, left, actor, now);
  }

  /**
   * Gives each restored volume the name of the one it replaces, which keeps its data under another
   * one: `set` tells those of two restores apart. Nothing is deleted. Answers with the previous
   * volume of each restore that had one.
   */
  async takeOver(
    application: Owner,
    restoring: readonly RestoredVolume[],
    set: string,
    actor: Actor,
    now: Date,
  ): Promise<Map<string, string>> {
    const stored = await this.store.ofApplication(application.id);
    const taken = new Set(stored.map((volume) => volume.name));
    const replaced = new Map<string, string>();
    for (const { restoreId, name, volumeId } of restoring) {
      const previous = stored.find((volume) => volume.name === name);
      const next = stored.find((volume) => volume.id === volumeId);
      if (!next) throw new Error('a restored volume is gone');
      // A volume the file names, or one detached, may already be called so.
      let aside = `${name}-${set}`;
      for (let again = 2; taken.has(aside); again++) aside = `${name}-${set}-${String(again)}`;
      taken.add(aside);
      if (previous) {
        await this.store.rename(previous.id, aside, now);
        replaced.set(restoreId, previous.id);
      }
      await this.store.rename(volumeId, name, now);
      await this.publish('volume.restored', application, [{ ...next, name }], actor, now, {
        ...(previous ? { previousVolumeId: previous.id, previousName: aside } : {}),
      });
    }
    return replaced;
  }

  /**
   * Detaches every volume of the application that `config` does not name, all of them without one:
   * the data stays on its server, and an entry that comes back finds it again.
   */
  async detach(
    application: Owner,
    config: ShipkeepConfig | undefined,
    actor: Actor,
    now: Date,
  ): Promise<void> {
    const named = new Set(config?.volumes?.map((volume) => volume.name));
    const unused = (await this.store.ofApplication(application.id)).filter(
      (volume) => volume.detachedAt === null && !named.has(volume.name),
    );
    await this.store.detach(
      unused.map((volume) => volume.id),
      now,
    );
    await this.publish('volume.detached', application, unused, actor, now);
  }

  private async publish(
    type:
      | 'volume.created'
      | 'volume.made'
      | 'volume.attached'
      | 'volume.detached'
      | 'volume.resized'
      | 'volume.restored',
    application: Owner,
    volumes: readonly Pick<StoredVolume, 'id' | 'name' | 'nodeId'>[],
    actor: Actor,
    now: Date,
    extra: Readonly<Record<string, number | string>> = {},
  ): Promise<void> {
    if (!volumes.length) return;
    await this.events.publish(
      volumes.map((volume) =>
        createEvent({
          type,
          organizationId: application.organizationId,
          actor,
          target: { type: 'volume', id: volume.id },
          payload: {
            projectId: application.projectId,
            environmentId: application.environmentId,
            applicationId: application.id,
            name: volume.name,
            nodeId: volume.nodeId,
            ...extra,
          },
          occurredAt: now,
        }),
      ),
    );
  }
}
