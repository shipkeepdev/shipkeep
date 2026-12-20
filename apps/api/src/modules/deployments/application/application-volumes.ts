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
  type StoredVolume,
} from '../domain/volumes';

import {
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

  of(applicationId: string): Promise<StoredVolume[]> {
    return this.store.ofApplication(applicationId);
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
  ): Promise<void> {
    await this.store.lockOfApplication(application.id);
    const { create, attach } = claimVolumes(
      config,
      await this.store.ofApplication(application.id),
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
  async made(application: Owner, config: ShipkeepConfig, actor: Actor, now: Date): Promise<void> {
    const made = namedVolumes(config, await this.store.ofApplication(application.id)).filter(
      (volume) => volume.madeAt === null,
    );
    await this.store.made(
      made.map((volume) => volume.id),
      now,
    );
    await this.publish('volume.made', application, made, actor, now);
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
      'volume.created' | 'volume.made' | 'volume.attached' | 'volume.detached' | 'volume.resized',
    application: Owner,
    volumes: readonly Pick<StoredVolume, 'id' | 'name' | 'nodeId'>[],
    actor: Actor,
    now: Date,
    extra: Readonly<Record<string, number>> = {},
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
