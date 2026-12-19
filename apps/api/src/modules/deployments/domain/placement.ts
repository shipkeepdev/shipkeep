import type { ShipkeepConfig } from '@shipkeep/config-schema';
import type {
  PlacementRejection,
  PlacementRequest,
  Resources,
  SchedulableNode,
} from '@shipkeep/domain';

import { observedStatus } from '../../fleet/domain/node';

import { diskBudget, resourceLimits } from './container-plan';

/** What placement needs from a node record. */
export interface NodeView {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly lastHeartbeatAt: Date | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly facts: Readonly<Record<string, string | number>>;
  /** Its WireGuard address (ADR 0033), which derives its container block (ADR 0034). */
  readonly wireguardIp?: string | null;
  /** Its WireGuard key: without one it is no member of the mesh, and takes no set. */
  readonly wireguardPublicKey?: string | null;
  /** Why it cannot serve routed networks yet; empty when it can, null before it said. */
  readonly privateNetworkUnready?: string | null;
}

/** Placed, unstopped replicas on a node, summed for scheduling. */
export interface NodeLoad {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly applications: readonly string[];
  /**
   * Replicas the deployment replaces, which `cpuMillis` and `memoryBytes` leave out. Present only
   * when there are some; they count again on a node with a control plane reservation (ADR 0021).
   */
  readonly replaced?: Resources;
}

/**
 * Architectures accepted for image applications. The image index is resolved, not inspected, so
 * every architecture agents run on is allowed; a wrong one fails when the agent pulls or starts it.
 */
const ARCHITECTURES = ['amd64', 'arm64'] as const;

/** The role an agent reports on a machine that runs the control plane alone (ADR 0028). */
export const CONTROL_PLANE_ONLY = 'control-plane-only';

/**
 * Scheduler view of the organization's nodes (SPEC 6), keyed by node name. Capacity comes from the
 * agent's facts, minus the control plane reservation it reports (ADR 0021); a node without them has
 * no capacity, so the scheduler skips it (`architecture`, `cpu` or `memory`) and still places on
 * the others. On a node with a reservation, the replicas a deployment replaces still count until it
 * ends (`surge`): both releases run there during switch-then-drain, beside the control plane.
 * Liveness is read at `now` (SPEC 5.2), so a node whose heartbeats stopped is not ready.
 */
export function schedulableNodes(
  nodes: readonly NodeView[],
  load: ReadonlyMap<string, NodeLoad>,
  now: Date,
): SchedulableNode[] {
  // A machine that runs the control plane alone never takes an application (ADR 0028).
  return nodes
    .filter((node) => node.status !== 'removed' && node.facts['role'] !== CONTROL_PLANE_ONLY)
    .map((node) => {
      const used = load.get(node.id);
      const reservation = {
        cpuMillis: amount(node.facts['reserved_cpu_millis']),
        memoryBytes: amount(node.facts['reserved_memory_bytes']),
      };
      const hostsControlPlane = reservation.cpuMillis > 0 || reservation.memoryBytes > 0;
      return {
        name: node.name,
        status: observedStatus(
          {
            status: node.status as Parameters<typeof observedStatus>[0]['status'],
            lastHeartbeatAt: node.lastHeartbeatAt,
          },
          now,
        ),
        architecture:
          typeof node.facts['architecture'] === 'string' ? node.facts['architecture'] : '',
        labels: node.labels,
        capacity: {
          cpuMillis: Math.max(
            0,
            wholeNumber(node.facts['cpu_count']) * 1000 - reservation.cpuMillis,
          ),
          memoryBytes: Math.max(
            0,
            wholeNumber(node.facts['memory_bytes']) - reservation.memoryBytes,
          ),
        },
        reserved: { cpuMillis: used?.cpuMillis ?? 0, memoryBytes: used?.memoryBytes ?? 0 },
        ...(hostsControlPlane && used?.replaced ? { surge: used.replaced } : {}),
        // Replicas expose ports on Docker networks only; nothing binds host ports.
        usedPorts: [],
        apps: used?.applications ?? [],
        volumes: [],
        // A node that reported no free disk is not checked (ADR 0022).
        ...withDiskFree(diskFree(node.facts['disk_free_bytes'])),
      };
    });
}

/**
 * A placed, unstopped allocation, as the load of its node needs it. A database's has no application
 * and no release (ADR 0038): it keeps its reservation whatever is deployed.
 */
export interface PlacedReplica {
  readonly nodeId: string;
  readonly applicationId: string | null;
  readonly releaseId: string | null;
  readonly cpuMillis: number;
  readonly memoryBytes: number;
}

/** The release a deployment places: the application's replicas of other releases are replaced. */
export interface ReplacingRelease {
  readonly applicationId: string;
  readonly releaseId: string;
  /** They stop before it starts (ADR 0038): the two releases never need room side by side. */
  readonly recreate?: boolean;
}

/**
 * Sums placed replicas into the load of each node (SPEC 6). The replicas that the deployment of
 * `replacing` replaces reserve nothing: they stop when it succeeds, and its own replicas are
 * removed when it fails, so only one of the two releases keeps its reservation. Counting both
 * would refuse every new release of an application on a node that the application fills. They
 * still count in `applications`, which only ranks nodes for spread, and in `replaced`, which
 * `schedulableNodes` counts on a node that hosts the control plane (ADR 0021), except for a
 * `recreate` deployment, which stops them first.
 *
 * `replicas` must come from one read: taking the replaced replicas from an earlier read could
 * free the room of replicas that were stopped in between, and so free it twice.
 */
export function nodeLoads(
  replicas: readonly PlacedReplica[],
  replacing?: ReplacingRelease,
): Map<string, NodeLoad> {
  const loads = new Map<string, NodeLoad>();
  for (const replica of replicas) {
    const current = loads.get(replica.nodeId) ?? { cpuMillis: 0, memoryBytes: 0, applications: [] };
    const replaced =
      replacing !== undefined &&
      replica.applicationId === replacing.applicationId &&
      replica.releaseId !== replacing.releaseId;
    const beside = replaced && !replacing.recreate;
    const before = current.replaced ?? { cpuMillis: 0, memoryBytes: 0 };
    loads.set(replica.nodeId, {
      cpuMillis: current.cpuMillis + (replaced ? 0 : replica.cpuMillis),
      memoryBytes: current.memoryBytes + (replaced ? 0 : replica.memoryBytes),
      applications:
        replica.applicationId === null || current.applications.includes(replica.applicationId)
          ? current.applications
          : [...current.applications, replica.applicationId],
      ...(beside || current.replaced
        ? {
            replaced: {
              cpuMillis: before.cpuMillis + (beside ? replica.cpuMillis : 0),
              memoryBytes: before.memoryBytes + (beside ? replica.memoryBytes : 0),
            },
          }
        : {}),
    });
  }
  return loads;
}

/**
 * The placement request of an image application's replicas (SPEC 2 `scale`, `resources`). It
 * reserves the limits the containers run under, defaults included. `volumes` are the ids of its
 * volumes that exist already: they decide its server (ADR 0038).
 */
export function placementRequest(
  applicationId: string,
  config: ShipkeepConfig,
  volumes: readonly string[] = [],
): PlacementRequest {
  return {
    app: applicationId,
    architectures: ARCHITECTURES,
    resources: resourceLimits(config),
    diskBytes: diskBudget(config),
    labels: Object.fromEntries(
      Object.entries(config.scale?.placement?.labels ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
    ports: [],
    spread: config.scale?.placement?.spread ?? 'node',
    nodes: config.scale?.placement?.nodes ?? [],
    volumes,
  };
}

function withDiskFree(bytes: number | undefined): { diskFreeBytes?: number } {
  return bytes === undefined ? {} : { diskFreeBytes: bytes };
}

/** The free disk a node reported; undefined when it reported none it can be trusted with. */
function diskFree(value: string | number | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A reported amount that may be zero; anything else counts as none. */
function amount(value: string | number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function wholeNumber(value: string | number | undefined): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** The reason when no node can take an application at all. */
export const NO_SERVER = 'no server runs applications; add one on the Servers page';

/**
 * Rejections that need more words than their name. On the machine that hosts the control plane, a
 * redeployment that does not fit beside the release it replaces is refused before it starts
 * (ADR 0021): lowering its limits or placing it on another server makes room.
 */
export const REJECTIONS: Partial<Record<PlacementRejection, string>> = {
  surge:
    'the old and the new release do not fit together beside the control plane reservation; lower the limits or place the application on another server',
  addresses:
    'no private address is left there for this environment: it has 29 per server, the replicas being replaced keep theirs until the switch, and those of stopped containers are freed once every server has applied the latest private network set; place some replicas on another server',
  private_network:
    "the environment runs there on its routed network, which the server cannot serve now (its page says why), and a replica on its plain network would be cut off from the environment's other containers",
};
