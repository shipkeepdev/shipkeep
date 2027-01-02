import { Inject, Injectable } from '@nestjs/common';

import {
  DATABASE_STORE,
  type DatabaseBackups,
  type DatabaseStore,
  type StoredDatabase,
} from '../../data/application/ports';
import { ApplicationVolumes } from '../../deployments/application/application-volumes';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import type { OwnedVolume } from '../../deployments/domain/volumes';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import type { MapReplica } from '../domain/application-state';

import { MAP_STORE, type MapStore, type MapTarget, type StoredMapApplication } from './ports';

/** Applications shown at most, and as many databases and volumes. */
export const MAPPED = 200;

export interface MapServer {
  readonly id: string;
  readonly name: string;
  readonly status: NodeStatus;
}
/** An application with each replica of the release that serves, and how its server is. */
export interface PlacedApplication extends Omit<StoredMapApplication, 'replicas'> {
  readonly replicas: readonly (MapReplica & { readonly serverId: string })[];
}
export interface Facts {
  readonly applications: readonly PlacedApplication[];
  readonly databases: readonly StoredDatabase[];
  /** How the backups of each database stand, by its id. */
  readonly backups: ReadonlyMap<string, DatabaseBackups>;
  /** Those of applications, the ones that nothing mounts any more included. */
  readonly volumes: readonly OwnedVolume[];
  /** Those that hold one of the applications, of their volumes or of the databases. */
  readonly servers: readonly MapServer[];
  readonly zone: string | undefined;
  /** More than `MAPPED` of something: the rest is missing. */
  readonly truncated: boolean;
}

/** What is known of an environment at one moment. Runs inside the caller's tenant transaction. */
@Injectable()
export class MapFacts {
  constructor(
    @Inject(MAP_STORE) private readonly store: MapStore,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: Pick<PipelineStore, 'zone'>,
    private readonly volumes: ApplicationVolumes,
  ) {}

  async of({ organizationId, ...target }: MapTarget, now: Date): Promise<Facts> {
    const { environmentId } = target;
    const stored = await this.store.applications({ organizationId, ...target }, MAPPED + 1);
    const applications = stored.slice(0, MAPPED);
    const found = await this.databases.ofEnvironments([environmentId], MAPPED + 1);
    const databases = found.slice(0, MAPPED);
    const held = await this.volumes.ofOrganization(organizationId, { environmentId });
    // A database's only volume is part of it.
    const volumes = held.items.filter(({ database }) => database === null);

    const holding = new Set([
      ...applications.flatMap(({ replicas }) => replicas.map(({ serverId }) => serverId)),
      ...databases.map(({ place }) => place.nodeId),
      ...volumes.filter(isMounted).map(({ nodeId }) => nodeId),
    ]);
    const servers = (await this.store.servers(organizationId, [...holding])).map(
      ({ id, name, ...node }) => ({ id, name, status: observedStatus(node, now) }),
    );
    const statuses = new Map(servers.map(({ id, status }) => [id, status]));
    return {
      applications: applications.map((application) => ({
        ...application,
        replicas: application.replicas.map((replica) => ({
          ...replica,
          server: statuses.get(replica.serverId) ?? 'removed',
        })),
      })),
      databases,
      backups: await this.databases.backups(databases.map(({ database }) => database.id)),
      volumes,
      servers,
      zone: await this.pipeline.zone(environmentId),
      truncated: stored.length > MAPPED || found.length > MAPPED || held.truncated,
    };
  }
}

/** Whether a release of its application uses it, or did when the application was last stopped. */
export function isMounted({ application, detachedAt }: OwnedVolume): boolean {
  return application !== null && detachedAt === null;
}
