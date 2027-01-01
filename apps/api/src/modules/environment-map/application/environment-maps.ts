import { Inject, Injectable } from '@nestjs/common';

import { type DatabaseView, databaseView } from '../../data/application/database-commands';
import { DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { type ApplicationState, applicationState, runs } from '../domain/application-state';
import { type ServiceLink, serviceLinks } from '../domain/service-links';

import {
  MAP_STORE,
  MAP_TRANSACTION,
  type MapStore,
  type MapTarget,
  type MapTransaction,
  type StoredMapApplication,
} from './ports';

/** Applications shown at most, and as many databases. */
export const MAPPED = 200;

export interface MapServer {
  readonly id: string;
  readonly name: string;
  readonly status: NodeStatus;
}
export interface MapApplication extends Pick<
  StoredMapApplication,
  'id' | 'name' | 'source' | 'release' | 'asked' | 'deployment'
> {
  readonly state: ApplicationState;
  readonly domains: readonly {
    readonly hostname: string;
    readonly automatic: boolean;
    readonly https: boolean;
  }[];
  /** Where its replicas are, and how many of them run there. */
  readonly servers: readonly {
    readonly id: string;
    readonly replicas: number;
    readonly running: number;
  }[];
}
export interface EnvironmentMap {
  readonly applications: readonly MapApplication[];
  readonly databases: readonly DatabaseView[];
  readonly servers: readonly MapServer[];
  readonly links: readonly ServiceLink[];
  readonly truncated: boolean;
}

/**
 * The map of an environment (ADR 0045): its services, what links them, and the servers that hold
 * them, worked out from what is declared and what runs. Nothing of it is stored. Reading it takes
 * `environment.read`, which names a server and says whether it answers, and nothing else of it.
 */
@Injectable()
export class EnvironmentMaps {
  constructor(
    @Inject(MAP_STORE) private readonly store: MapStore,
    @Inject(MAP_TRANSACTION) private readonly transaction: MapTransaction,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: Pick<PipelineStore, 'zone'>,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  read(context: SecurityContext, target: MapTarget, now = new Date()): Promise<EnvironmentMap> {
    const permission = 'environment.read';
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, { ...target });
        return this.transaction.runTenant(target.organizationId, () => this.map(target, now));
      },
      { permission, target },
    );
  }

  private async map(target: MapTarget, now: Date): Promise<EnvironmentMap> {
    const applications = await this.store.applications(target, MAPPED + 1);
    const databases = await this.databases.ofEnvironments([target.environmentId], MAPPED + 1);
    const truncated = applications.length > MAPPED || databases.length > MAPPED;
    const [shown, stored] = [applications.slice(0, MAPPED), databases.slice(0, MAPPED)];

    const holding = new Set([
      ...shown.flatMap(({ replicas }) => replicas.map(({ serverId }) => serverId)),
      ...stored.map(({ place }) => place.nodeId),
    ]);
    const servers = (await this.store.servers(target.organizationId, [...holding])).map(
      ({ id, name, ...node }) => ({ id, name, status: observedStatus(node, now) }),
    );
    const statuses = new Map(servers.map(({ id, status }) => [id, status]));

    const zone = await this.pipeline.zone(target.environmentId);
    const backups = await this.databases.backups(stored.map(({ database }) => database.id));
    return {
      applications: shown.map((application) => mapped(application, statuses)),
      databases: stored.map((one) => databaseView(one, zone, backups.get(one.database.id))),
      servers,
      // Both ends of a link are among what was read: one created meanwhile waits for the next map.
      links: serviceLinks(
        shown,
        stored.map(({ database }) => database),
        zone,
      ),
      truncated,
    };
  }
}

function mapped(
  application: StoredMapApplication,
  statuses: ReadonlyMap<string, NodeStatus>,
): MapApplication {
  const { id, name, source, release, asked, deployment, serving, domains, automatic } = application;
  const replicas = application.replicas.map(({ state, serverId }) => ({
    serverId,
    state,
    server: statuses.get(serverId) ?? 'removed',
  }));
  const servers = new Map<string, { id: string; replicas: number; running: number }>();
  for (const replica of replicas) {
    const on = servers.get(replica.serverId) ?? { id: replica.serverId, replicas: 0, running: 0 };
    on.replicas += 1;
    if (runs(replica)) on.running += 1;
    servers.set(on.id, on);
  }
  return {
    id,
    name,
    source,
    release,
    asked,
    deployment,
    state: applicationState(serving, asked, replicas),
    domains: [
      ...domains.map((hostname) => ({ hostname, automatic: false, https: true })),
      ...automatic.map((address) => ({ ...address, automatic: true })),
    ],
    servers: [...servers.values()],
  };
}
