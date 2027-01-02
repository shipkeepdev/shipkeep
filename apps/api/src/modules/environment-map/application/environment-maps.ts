import { Inject, Injectable } from '@nestjs/common';

import { type DatabaseView, databaseView } from '../../data/application/database-commands';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { type ApplicationState, applicationState, runs } from '../domain/application-state';
import { type ServiceLink, serviceLinks } from '../domain/service-links';

import { isMounted, MapFacts, type MapServer, type PlacedApplication } from './map-facts';
import { MAP_TRANSACTION, type MapTarget, type MapTransaction } from './ports';

export interface MapApplication extends Pick<
  PlacedApplication,
  'id' | 'name' | 'source' | 'repository' | 'release' | 'asked' | 'deployment'
> {
  /** The image it declares; null when it is built from a repository. */
  readonly image: string | null;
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
  readonly volumes: readonly MapVolume[];
}
export interface MapVolume {
  readonly id: string;
  readonly name: string;
  /** The server that holds its data. */
  readonly serverId: string;
  readonly lastBackupAt: Date | null;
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
    @Inject(MAP_TRANSACTION) private readonly transaction: MapTransaction,
    private readonly facts: MapFacts,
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
    const facts = await this.facts.of(target, now);
    const { applications, databases, backups, servers, zone, truncated } = facts;
    const volumes = new Map<string | undefined, MapVolume[]>();
    for (const volume of facts.volumes.filter(isMounted)) {
      const { id, name, nodeId, backup, application } = volume;
      const of = volumes.get(application?.id) ?? [];
      of.push({ id, name, serverId: nodeId, lastBackupAt: backup?.lastSucceededAt ?? null });
      volumes.set(application?.id, of);
    }
    return {
      applications: applications.map((one) => mapped(one, volumes.get(one.id) ?? [])),
      databases: databases.map((one) => databaseView(one, zone, backups.get(one.database.id))),
      servers,
      // Both ends of a link are among what was read: one created meanwhile waits for the next map.
      links: serviceLinks(
        // An automatic address names its application as well as one of `domains`.
        applications.map(({ automatic, ...one }) => ({
          ...one,
          domains: [...one.domains, ...automatic.map(({ hostname }) => hostname)],
        })),
        databases.map(({ database }) => database),
        zone,
      ),
      truncated,
    };
  }
}

function mapped(application: PlacedApplication, volumes: readonly MapVolume[]): MapApplication {
  const { id, name, source, repository, release, asked, deployment, serving } = application;
  const { build } = application.config;
  const { domains, automatic, replicas } = application;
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
    repository,
    image: build?.type === 'image' ? (build.image ?? null) : null,
    release,
    asked,
    deployment,
    state: applicationState(serving, asked, replicas),
    domains: [
      ...domains.map((hostname) => ({ hostname, automatic: false, https: true })),
      ...automatic.map((address) => ({ ...address, automatic: true })),
    ],
    servers: [...servers.values()],
    volumes: [...volumes].sort((a, b) => (a.name < b.name ? -1 : 1)),
  };
}
