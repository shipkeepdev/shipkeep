import type { ShipkeepConfig } from '@shipkeep/config-schema';
import {
  awaitedServers,
  CPU_OVERCOMMIT,
  isDomainError,
  leftServers,
  type PlacementRejection,
  type PlacementRequest,
  placeReplicas,
  type Resources,
  type SchedulableNode,
} from '@shipkeep/domain';

import {
  assertDatabasesRun,
  databasesRefusal,
  reachesDatabases,
  type ReferencedDatabase,
} from '../domain/databases';
import {
  type NodeLoad,
  type NodeView,
  placementRequest,
  schedulableNodes,
} from '../domain/placement';
import { onNetwork, type ServerNetwork, withAddressesTaken } from '../domain/private-addresses';
import { namedVolumes, volumesRefusal } from '../domain/volumes';

import type { ApplicationVolumes } from './application-volumes';
import type { PipelineApplication, ReferencedDatabases } from './ports';
import type { WorkloadNetworks } from './workload-networks';

/** What decides where an application runs, beside the servers themselves. */
export interface PlacementSources {
  readonly networks: Pick<WorkloadNetworks, 'choose' | 'routes'>;
  readonly volumes: Pick<ApplicationVolumes, 'of'>;
  readonly databases: ReferencedDatabases;
}
/** The servers at `now`, each with the load it has without the release that is replaced. */
export interface Servers {
  readonly nodes: readonly NodeView[];
  readonly load: ReadonlyMap<string, NodeLoad>;
  readonly now: Date;
  /** Since when the control plane has listened to their agents (observedStatus). */
  readonly listeningSince?: Date | undefined;
  /** What is placed in thought before this release, and recorded nowhere. */
  readonly before?: PlacedBefore;
}

/** Releases placed in thought one after the other: each leaves less room to the next. */
export class PlacedBefore {
  private readonly replicas: { readonly nodeId: string; readonly resources: Resources }[] = [];
  /** The private addresses they take, by server id. */
  readonly addresses = new Map<string, number>();

  add({ nodes, resources, networks }: Extract<ReleasePlacement, { nodes: unknown }>): void {
    for (const { id: nodeId } of nodes) {
      this.replicas.push({ nodeId, resources });
      if (networks.get(nodeId)?.kind === 'routed')
        this.addresses.set(nodeId, (this.addresses.get(nodeId) ?? 0) + 1);
    }
  }

  beside(load: ReadonlyMap<string, NodeLoad>): ReadonlyMap<string, NodeLoad> {
    const loads = new Map(load);
    for (const { nodeId, resources } of this.replicas) {
      const held = loads.get(nodeId) ?? { cpuMillis: 0, memoryBytes: 0, applications: [] };
      loads.set(nodeId, {
        ...held,
        cpuMillis: held.cpuMillis + resources.cpuMillis,
        memoryBytes: held.memoryBytes + resources.memoryBytes,
      });
    }
    return loads;
  }
}

/** A database that is about to move, as it will be. */
export interface MovedDatabase {
  readonly database: ReferencedDatabase;
  readonly routed: boolean;
}

/** A server for each replica, or why there is none. */
export type ReleasePlacement = {
  /** The servers to hear from first, by name: quiet for a moment, they may well be the ones. */
  readonly awaited: readonly string[];
} & (
  | {
      readonly nodes: readonly NodeView[];
      /** Why the servers that ran it, and no longer do, could not keep it: by server id. */
      readonly left: Readonly<Record<string, PlacementRejection>>;
      readonly resources: PlacementRequest['resources'];
      readonly networks: ReadonlyMap<string, ServerNetwork>;
    }
  | {
      readonly failure: string;
      /** By server name, when servers refused it. */
      readonly rejections: Readonly<Record<string, PlacementRejection>>;
    }
);

/**
 * Where the replicas of a release go (SPEC 6): for its deployment, and to tell beforehand whether
 * an application can follow a database that is about to move, or where it would go without a server.
 * In the caller's transaction, which holds the placement lock when it then places the release.
 */
export async function placeRelease(
  { networks: workloads, volumes, databases: stored }: PlacementSources,
  application: Omit<PipelineApplication, 'name' | 'repository'>,
  config: ShipkeepConfig,
  replicas: number,
  { nodes, load, now, listeningSince, before }: Servers,
  moved?: MovedDatabase,
): Promise<ReleasePlacement> {
  // Where the environment's replicas run on its routed network, each takes one of its
  // addresses there, and a server that cannot serve that network takes none (ADR 0034).
  const networks = withAddressesTaken(
    await workloads.choose(application, nodes),
    before?.addresses ?? new Map(),
  );
  const byName = new Map(nodes.map((node) => [node.name, node]));
  // Without the private network, the databases it refers to decide the server; with it, a server
  // that runs them comes first (ADR 0038).
  const databases = (await stored.of(application, config)).map((database) =>
    database.name === moved?.database.name ? moved.database : database,
  );
  const routes = await workloads.routes(
    databases.map((database) => database.allocationId),
    now,
  );
  const routed = (database: ReferencedDatabase) =>
    database === moved?.database ? moved.routed : routes.has(database.allocationId);
  // The data decides the server: only the one that stores every volume there is.
  const named = namedVolumes(config, await volumes.of(application.id));
  const loads = before?.beside(load) ?? load;
  const scheduler = schedulableNodes([...nodes], loads, now, listeningSince).map((schedulable) => {
    const node = byName.get(schedulable.name);
    if (!node) return schedulable;
    const network = networks.get(node.id);
    const held = named.filter((volume) => volume.nodeId === node.id).map(({ id }) => id);
    const databasesUnreachable = !reachesDatabases(node, network, databases, routed);
    const near = databases.filter((database) => database.nodeId === node.id).length;
    return onNetwork(
      { ...schedulable, volumes: held, databasesUnreachable, databases: near },
      network,
    );
  });
  try {
    assertDatabasesRun(config, databases);
    const request = placementRequest(application.id, config, named);
    const placed = schedule(
      request,
      replicas,
      scheduler,
      (rejections) =>
        databasesRefusal(databases, routed, rejections, explain) ??
        volumesRefusal(named, rejections, explain),
    );
    const awaited = awaitedServers(request, replicas, scheduler);
    if ('failure' in placed) return { ...placed, awaited };
    return {
      awaited,
      nodes: placed.nodes.flatMap((name) => byName.get(name) ?? []),
      left: Object.fromEntries(
        Object.entries(leftServers(request, scheduler, placed.nodes)).flatMap(([name, why]) => {
          const node = byName.get(name);
          return node ? [[node.id, why]] : [];
        }),
      ),
      resources: request.resources,
      networks,
    };
  } catch (error: unknown) {
    // Same rule as for the planner: a release that cannot be scheduled fails, it is not retried.
    if (!isDomainError(error)) throw error;
    return { awaited: [], failure: error.message, rejections: {} };
  }
}

/** The node of each replica, or why one of them fits nowhere. Pure: it only throws domain errors. */
function schedule(
  request: PlacementRequest,
  replicas: number,
  nodes: readonly SchedulableNode[],
  /** Why its databases or its volumes, which decide its server, keep it from running. */
  pinned: (rejections: Readonly<Record<string, PlacementRejection>>) => string | undefined,
):
  | { readonly nodes: readonly string[] }
  | {
      readonly failure: string;
      readonly rejections: Readonly<Record<string, PlacementRejection>>;
    } {
  const placed = placeReplicas(request, replicas, nodes);
  if (placed.unplaced === 0) return { nodes: placed.nodes };
  const rejections = placed.rejections ?? {};
  const failure = pinned(rejections);
  if (failure) return { failure, rejections };
  // Why the failing replica was refused, beside the replicas placed before it. Without a node to
  // refuse it, the organization has no server that runs applications: none, or only control
  // plane machines (ADR 0028).
  const reasons =
    Object.entries(rejections)
      .map(
        ([node, why]) =>
          `${node}: ${shortage(why, node, request, placed.nodes, nodes) ?? explain(why)}`,
      )
      .join(', ') || NO_SERVER;
  return {
    failure: `No node can run replica ${String(replicas - placed.unplaced + 1)} of ${String(replicas)} (${reasons}).`,
    rejections,
  };
}

/** The reason when no node can take an application at all. */
const NO_SERVER = 'no server runs applications; add one on the Servers page';

/**
 * Rejections that need more words than their name. On the machine that hosts the control plane, a
 * redeployment that does not fit beside the release it replaces is refused before it starts
 * (ADR 0021): lowering its limits or placing it on another server makes room.
 */
const REJECTIONS: Partial<Record<PlacementRejection, string>> = {
  databases:
    'it does not reach the databases the configuration refers to: they are on another server, and it is not on the private network with them, or its agent is too old for databases',
  disk: 'not enough free disk space, beside what its volumes may still take',
  volume_over_size:
    'one of its volumes has grown past its size; raise that size or remove files to place anything new there',
  surge:
    'the old and the new release do not fit together beside the control plane reservation; lower the limits or place the application on another server',
  addresses:
    'no private address is left there for this environment: it has 29 per server, the replicas being replaced keep theirs until the switch, and those of stopped containers are freed once every server has applied the latest private network set; place some replicas on another server',
  private_network:
    "the environment runs there on its routed network, which the server cannot serve now (its page says why), and a replica on its plain network would be cut off from the environment's other containers",
};

/**
 * How much a node lacks: what a replica reserves, and what is left there beside the replicas of the
 * same release placed before it. Whoever wrote no `resources` learns from it that the default counts.
 */
function shortage(
  why: PlacementRejection,
  name: string,
  { resources }: PlacementRequest,
  placed: readonly string[],
  nodes: readonly SchedulableNode[],
): string | undefined {
  const node = nodes.find((candidate) => candidate.name === name);
  if (!node || (why !== 'cpu' && why !== 'memory')) return undefined;
  const { capacity, reserved } = node;
  const [amount, what] =
    why === 'cpu' ? (['cpuMillis', 'CPU'] as const) : (['memoryBytes', 'memory'] as const);
  if (capacity[amount] === 0)
    return `it has no ${what} for applications: its agent reported none, or the control plane keeps all of it`;
  const advice = `lower resources.${why} or place the application on another server`;
  if (why === 'cpu' && resources.cpuMillis > capacity.cpuMillis)
    return `a replica's limit of ${cpus(resources.cpuMillis)} is above the ${cpus(capacity.cpuMillis)} it has for applications; ${advice}`;
  const used =
    reserved[amount] + placed.filter((other) => other === name).length * resources[amount];
  // Rounded apart: what is asked always reads as more than what is left.
  if (why === 'cpu') {
    const asked = Math.ceil(resources.cpuMillis / CPU_OVERCOMMIT);
    const left = Math.max(0, Math.floor(capacity.cpuMillis - used / CPU_OVERCOMMIT));
    return `not enough free CPU: a replica reserves ${cpus(asked)}, a quarter of its limit, and ${cpus(left)} is left; ${advice}`;
  }
  const asked = Math.ceil(resources.memoryBytes / MiB);
  const left = Math.max(0, Math.floor((capacity.memoryBytes - used) / MiB));
  return `not enough free memory: a replica reserves ${String(asked)} MiB and ${String(left)} MiB is left; ${advice}`;
}

const MiB = 2 ** 20;
const cpus = (millis: number): string => `${String(millis / 1000)} CPU`;

function explain(why: PlacementRejection): string {
  return REJECTIONS[why] ?? why;
}
