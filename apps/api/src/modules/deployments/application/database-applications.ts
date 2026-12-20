import { Inject, Injectable } from '@nestjs/common';
import {
  createEvent,
  isDomainError,
  type PlacementRejection,
  type Resources,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import { OrganizationQuotas } from '../../quotas/application/organization-quotas';
import { type LeftBehind, onServerAway, type RedeployRefusal } from '../domain/databases';
import { applicationInMaintenance, inMaintenance } from '../domain/maintenance';
import {
  applicationNotRunning,
  deploymentInProgress,
  type Release,
  type ReleaseDraft,
  rollbackDraft,
} from '../domain/release';

import { ApplicationVolumes } from './application-volumes';
import {
  type ApplicationOfDatabase,
  DEPLOYMENT_STORE,
  DEPLOYMENT_WAKER,
  type DeploymentStore,
  type DeploymentWaker,
  PIPELINE_STORE,
  type PipelineStore,
  REFERENCED_DATABASES,
  type ReferencedDatabases,
} from './ports';
import { placeRelease } from './release-placement';
import { WorkloadNetworks } from './workload-networks';

function leftReason(why: PlacementRejection | undefined): LeftBehind['reason'] {
  if (why === 'volume' || why === 'volumes_split') return 'volumes';
  return why === 'cpu' || why === 'memory' || why === 'disk' || why === 'surge' ? 'room' : 'other';
}

/** By the code of the refusal. */
const REASONS: Partial<Record<string, RedeployRefusal['reason']>> = {
  application_in_maintenance: 'maintenance',
  quota_exceeded: 'quota',
};

/** Where a database serves, or will. */
interface DatabaseAt {
  readonly allocationId: string;
  readonly nodeId: string;
}
interface DatabaseName {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly name: string;
}

/**
 * The applications that use a managed database (ADR 0038): those with a container that has its
 * connection string, or about to have one. Every method runs inside the caller's tenant
 * transaction.
 */
@Injectable()
export class DatabaseApplications {
  constructor(
    @Inject(DEPLOYMENT_STORE) private readonly store: DeploymentStore,
    @Inject(DEPLOYMENT_WAKER) private readonly waker: DeploymentWaker,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    @Inject(REFERENCED_DATABASES) private readonly databases: ReferencedDatabases,
    private readonly networks: WorkloadNetworks,
    private readonly volumes: ApplicationVolumes,
    private readonly quotas: OrganizationQuotas,
    private readonly events: DomainEventBus,
  ) {}

  /** With the last deployment of each that a rotation asked for, or another operation. */
  using(
    database: DatabaseName,
    trigger: 'rotation' | 'restore' = 'rotation',
  ): Promise<ApplicationOfDatabase[]> {
    return this.store.usingDatabase(database.environmentId, database.name, trigger);
  }

  /**
   * Those that use the database, and whether every replica of each reaches it at that place: on the
   * same server, or both on the environment's routed network (ADR 0034).
   */
  async reaching(
    database: DatabaseName,
    place: DatabaseAt,
    now: Date,
  ): Promise<
    (ApplicationOfDatabase & {
      readonly reaches: boolean;
      /** The server of one of its replicas, when it does not answer. */
      readonly away: string | null;
    })[]
  > {
    const users = await this.using(database, 'restore');
    const replicas = users.flatMap((user) => user.replicas.map((one) => one.allocationId));
    const routes = await this.networks.routes([place.allocationId, ...replicas], now);
    const routed = routes.has(place.allocationId);
    // One that was removed is asked nothing, so it holds nothing back.
    const away = new Map(
      (await this.pipeline.nodes(database.organizationId))
        .filter(
          (node) => observedStatus({ ...node, status: node.status as NodeStatus }, now) === 'down',
        )
        .map((node) => [node.id, node.name]),
    );
    return users.map((user) => ({
      ...user,
      away: user.replicas.flatMap(({ nodeId }) => away.get(nodeId) ?? []).at(0) ?? null,
      reaches: user.replicas.every(
        ({ allocationId, nodeId }) =>
          nodeId === place.nodeId || (routed && routes.has(allocationId)),
      ),
    }));
  }

  /**
   * Those that would not follow the database to that place, where it is recorded but does not serve
   * yet: their volumes are elsewhere, the server has no room left for them, or the organization no
   * deployment. Told before anything starts, from the servers and the quota as they are now.
   */
  async leftBehind(
    database: DatabaseName,
    place: DatabaseAt & { readonly nodeName: string },
    now: Date,
  ): Promise<LeftBehind[]> {
    const { organizationId, projectId, environmentId } = database;
    const apart = (await this.reaching(database, place, now)).filter(({ reaches }) => !reaches);
    if (!apart.length) return [];
    const left: LeftBehind[] = [];
    const nodes = await this.pipeline.nodes(organizationId);
    const routed = (await this.networks.routes([place.allocationId], now)).size > 0;
    const moved = {
      database: {
        name: database.name,
        state: 'running' as const,
        nodeId: place.nodeId,
        serverName: place.nodeName,
        serverRemoved: false,
        allocationId: place.allocationId,
      },
      routed,
    };
    // What those before it in this list take: a deployment each, room, and private addresses.
    let following = 0;
    const followed: { readonly nodeId: string; readonly resources: Resources }[] = [];
    const addresses = new Map<string, number>();
    for (const { id, name, away } of apart) {
      if (away !== null) {
        left.push({ id, name, ...onServerAway(away) });
        continue;
      }
      const serving = await this.store.serving(id);
      const release = serving && (await this.store.release(id, serving.releaseId));
      // It serves nothing yet: the deployment under way is placed where the database is by then.
      if (!release) continue;
      if (inMaintenance(serving)) {
        left.push({ id, name, reason: 'maintenance', message: applicationInMaintenance().message });
        continue;
      }
      const refusal = await this.quotas.deploymentRefusal(organizationId, following, now);
      if (refusal) {
        left.push({ id, name, reason: 'quota', message: refusal.message });
        continue;
      }
      const { config } = release;
      const load = new Map(
        await this.pipeline.load(organizationId, {
          applicationId: id,
          // None of the stored ones: all of them make room for it.
          releaseId: '',
          recreate: rollbackDraft(release).plan.recreate === true,
        }),
      );
      for (const { nodeId, resources } of followed) {
        const held = load.get(nodeId) ?? { cpuMillis: 0, memoryBytes: 0, applications: [] };
        load.set(nodeId, {
          ...held,
          cpuMillis: held.cpuMillis + resources.cpuMillis,
          memoryBytes: held.memoryBytes + resources.memoryBytes,
        });
      }
      const placed = await placeRelease(
        { networks: this.networks, volumes: this.volumes, databases: this.databases },
        { id, organizationId, projectId, environmentId },
        config,
        config.scale?.replicas ?? 1,
        { nodes, load, now },
        { ...moved, addresses },
      );
      if ('failure' in placed) {
        const why = placed.rejections[place.nodeName] as PlacementRejection | undefined;
        left.push({ id, name, reason: leftReason(why), message: placed.failure });
        continue;
      }
      following++;
      for (const { id: nodeId } of placed.nodes) {
        followed.push({ nodeId, resources: placed.resources });
        if (placed.networks.get(nodeId)?.kind === 'routed')
          addresses.set(nodeId, (addresses.get(nodeId) ?? 0) + 1);
      }
    }
    return left;
  }

  /**
   * Deploys what an application serves again, as the system: a copy of its release, whose
   * containers get the password in use when they are made. Answers why when it cannot be.
   */
  async deployAgain(
    database: DatabaseName,
    applicationId: string,
    now: Date,
    trigger: 'rotation' | 'restore' = 'rotation',
  ): Promise<RedeployRefusal | undefined> {
    let source: Release | undefined;
    let draft: ReleaseDraft;
    try {
      const running = await this.store.active(applicationId);
      if (running) throw deploymentInProgress(running.state);
      const serving = await this.store.serving(applicationId);
      if (inMaintenance(serving)) throw applicationInMaintenance();
      source = serving && (await this.store.release(applicationId, serving.releaseId));
      if (!source) throw applicationNotRunning();
      draft = rollbackDraft(source);
      await this.quotas.assertDeployment(database.organizationId, false, now);
    } catch (error: unknown) {
      if (!isDomainError(error)) throw error;
      return { reason: REASONS[error.code] ?? 'other', message: error.message };
    }
    // From here on something is written: one queued at the same moment undoes the whole round,
    // which its worker runs again.
    const release = await this.store.copyRelease(source, null, now);
    const deployment = release && (await this.store.queue(release, draft, trigger, null, now));
    if (!deployment) throw deploymentInProgress();
    const event = (type: string, target: string, id: string, payload: object) =>
      createEvent({
        type,
        organizationId: database.organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: target, id },
        payload: {
          projectId: database.projectId,
          environmentId: database.environmentId,
          applicationId,
          ...payload,
        },
        occurredAt: now,
      });
    await this.events.publish([
      event('release.created', 'release', release.id, {
        number: release.number,
        image: release.image,
        configSha: release.configSha,
        copyOf: source.number,
      }),
      event('deployment.queued', 'deployment', deployment.id, {
        releaseId: release.id,
        trigger: deployment.trigger,
        database: database.name,
      }),
    ]);
    await this.waker.wake(database.organizationId, deployment.id);
    return undefined;
  }
}
