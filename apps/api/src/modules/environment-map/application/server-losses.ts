import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError } from '@shipkeep/domain';

import { ApplicationVolumes } from '../../deployments/application/application-volumes';
import {
  PIPELINE_STORE,
  type PipelineStore,
  REFERENCED_DATABASES,
  type ReferencedDatabases,
} from '../../deployments/application/ports';
import {
  PlacedBefore,
  placeRelease,
  type PlacementSources,
} from '../../deployments/application/release-placement';
import { WorkloadNetworks } from '../../deployments/application/workload-networks';
import { applicationInMaintenance } from '../../deployments/domain/maintenance';
import { strategy } from '../../deployments/domain/release';
import { namedVolumes } from '../../deployments/domain/volumes';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { type ApplicationState, applicationState, runs } from '../domain/application-state';

import { MapFacts, type MapServer, type PlacedApplication } from './map-facts';
import { MAP_TRANSACTION, type MapTarget, type MapTransaction } from './ports';

/**
 * What would bring an application back. `redeploy`: a deployment, which would find room on other
 * servers. `restore`: its data first, which is on the server. `refused`: no other server takes it,
 * or it is in maintenance.
 */
export const RECOVERIES = ['redeploy', 'restore', 'refused'] as const;

interface Recovery {
  readonly recovery: (typeof RECOVERIES)[number];
  /** Where a deployment would put its replicas, and how many. */
  readonly servers: readonly {
    readonly id: string;
    readonly name: string;
    readonly replicas: number;
  }[];
  /** Why it is refused, in the words of a deployment that fails or that cannot start. */
  readonly refusal: string | null;
}
const RESTORED: Recovery = { recovery: 'restore', servers: [], refusal: null };
const refused = (refusal: string): Recovery => ({ recovery: 'refused', servers: [], refusal });

interface ApplicationWithout extends Recovery {
  readonly id: string;
  /** What it would do then, from the replicas it has elsewhere. */
  readonly state: ApplicationState;
  readonly running: number;
  /** The databases it refers to, and the volumes it mounts, that are on the server. */
  readonly databases: readonly string[];
  readonly volumes: readonly string[];
}
export interface ServerLoss {
  readonly server: MapServer;
  readonly applications: readonly ApplicationWithout[];
  /** What is on the server and nowhere else, but for its last backup. */
  readonly databases: readonly { readonly id: string; readonly lastBackupAt: Date | null }[];
  readonly volumes: readonly {
    readonly id: string;
    readonly name: string;
    /** Null once its application is deleted. */
    readonly applicationId: string | null;
    readonly lastBackupAt: Date | null;
  }[];
  readonly truncated: boolean;
}

/**
 * What an environment would lose with a server (ADR 0045). A question: nothing is locked, moved,
 * written or audited, and the answer is the scheduler's that places real deployments (SPEC 6), fed
 * with the servers as they are and that one taken out.
 */
@Injectable()
export class ServerLosses {
  constructor(
    @Inject(MAP_TRANSACTION) private readonly transaction: MapTransaction,
    @Inject(PIPELINE_STORE) private readonly pipeline: Pick<PipelineStore, 'nodes' | 'placements'>,
    @Inject(REFERENCED_DATABASES) private readonly databases: ReferencedDatabases,
    private readonly networks: WorkloadNetworks,
    private readonly volumes: ApplicationVolumes,
    private readonly facts: MapFacts,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  /** The reasons of a refusal name other servers: it takes what reading a failed deployment does. */
  of(
    context: SecurityContext,
    target: MapTarget,
    serverId: string,
    now = new Date(),
  ): Promise<ServerLoss> {
    const permission = 'deploy.run';
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, { ...target });
        return this.transaction.runTenant(target.organizationId, () =>
          this.without(target, serverId, now),
        );
      },
      { permission, target },
    );
  }

  private async without(target: MapTarget, serverId: string, now: Date): Promise<ServerLoss> {
    const facts = await this.facts.of(target, now);
    const server = facts.servers.find(({ id }) => id === serverId);
    // Answering that nothing would stop, for a server that is not the one meant, would mislead.
    if (!server) throw new NotFoundError('node');
    const databases = facts.databases.filter(({ place }) => place.nodeId === serverId);
    const volumes = facts.volumes.filter(({ nodeId }) => nodeId === serverId);

    const touched = facts.applications.flatMap((application) => {
      // Nothing of it runs: there is nothing to stop. Its volumes are told with the others.
      if (!application.serving || application.serving.stop) return [];
      const left = application.replicas.filter((replica) => replica.serverId !== serverId);
      const refs = new Set(application.databases.map(({ ref }) => ref));
      const held = {
        databases: databases.flatMap(({ database: { id, name } }) => (refs.has(name) ? [id] : [])),
        volumes: namedVolumes(
          application.config,
          volumes.filter((volume) => volume.application?.id === application.id),
        ).map(({ id }) => id),
      };
      const pinned = held.databases.length > 0 || held.volumes.length > 0;
      if (!pinned && left.length === application.replicas.length) return [];
      return [{ application, left, held, pinned }];
    });
    const recoveries = await this.place(
      target,
      serverId,
      touched
        .filter(({ pinned }) => !pinned)
        .map(({ application, left }) => ({ ...application, elsewhere: left.length > 0 })),
      now,
    );
    const applications = touched.map(({ application, left, held }) => ({
      id: application.id,
      state: applicationState(application.serving, application.asked, left),
      running: left.filter(runs).length,
      ...held,
      ...(recoveries.get(application.id) ?? RESTORED),
    }));
    return {
      server,
      applications,
      databases: databases.map(({ database: { id } }) => ({
        id,
        lastBackupAt: facts.backups.get(id)?.lastSucceededAt ?? null,
      })),
      volumes: volumes.map(({ id, name, application, backup }) => ({
        id,
        name,
        applicationId: application?.id ?? null,
        lastBackupAt: backup?.lastSucceededAt ?? null,
      })),
      truncated: facts.truncated,
    };
  }

  /**
   * Places applications on the other servers, each beside those before it: first those that have
   * nothing left, which a deployment brings back, then those that run with fewer replicas.
   */
  private async place(
    target: MapTarget,
    serverId: string,
    applications: readonly (PlacedApplication & { readonly elsewhere: boolean })[],
    now: Date,
  ): Promise<Map<string, Recovery>> {
    const recoveries = new Map<string, Recovery>();
    if (!applications.length) return recoveries;
    const { organizationId } = target;
    const nodes = (await this.pipeline.nodes(organizationId)).filter(({ id }) => id !== serverId);
    // Nothing changes in between, so what is read once serves for each of them.
    const reading = await this.pipeline.placements(organizationId, target.environmentId);
    const chosen = await this.networks.chooser(target.environmentId, nodes, reading);
    const sources: PlacementSources = {
      networks: {
        choose: ({ id }) => Promise.resolve(chosen(id)),
        routes: (ids, at) => this.networks.routes(ids, at),
      },
      volumes: this.volumes,
      databases: this.databases,
    };
    const before = new PlacedBefore();
    const replaced = new Set<string>();
    const order = [...applications].sort((a, b) => Number(a.elsewhere) - Number(b.elsewhere));
    for (const { id, config, asked, serving } of order) {
      // No deployment leaves maintenance, so it takes no room either.
      if (serving?.maintenance === 'enter') {
        recoveries.set(id, refused(applicationInMaintenance().message));
        continue;
      }
      // Its replicas on other servers make room for it, as in any deployment of it.
      const recreate = strategy(config).recreate === true;
      const load = reading.load({ applicationId: id, releaseId: '', recreate }, replaced);
      const placed = await placeRelease(sources, { id, ...target }, config, asked, {
        nodes,
        load,
        now,
        before,
      });
      if ('failure' in placed) {
        recoveries.set(id, refused(placed.failure));
        continue;
      }
      before.add(placed);
      // Its deployment ends before the next one starts: the replicas it had elsewhere are gone.
      // Their private addresses still count, as each is kept until its server let go of it.
      replaced.add(id);
      const servers = new Map<string, { id: string; name: string; replicas: number }>();
      for (const node of placed.nodes) {
        const on = servers.get(node.id) ?? { id: node.id, name: node.name, replicas: 0 };
        on.replicas += 1;
        servers.set(on.id, on);
      }
      recoveries.set(id, { recovery: 'redeploy', servers: [...servers.values()], refusal: null });
    }
    return recoveries;
  }
}
