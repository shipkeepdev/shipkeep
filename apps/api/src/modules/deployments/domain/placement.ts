import type { ShipkeepConfig } from '@shipkeep/config-schema';
import {
  type PlacementRequest,
  type Resources,
  type SchedulableNode,
  usageLevel,
} from '@shipkeep/domain';

import { observedStatus } from '../../fleet/domain/node';

import { diskBudget, resourceLimits } from './container-plan';
import { addedVolumeBytes, declaredSizes, type StoredVolume, unusedBytes } from './volumes';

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
  /** The domain it gives its applications an address under (ADR 0039). */
  readonly applicationDomain?: string | null;
  /** Its public addresses, as an administrator declared them. */
  readonly publicAddresses?: readonly string[];
}

/** Placed, unstopped replicas on a node, summed for scheduling. */
export interface NodeLoad {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly applications: readonly string[];
  /** The application being deployed is stopped, and this node served it last. */
  readonly servedLast?: boolean;
  /**
   * Replicas the deployment replaces, which `cpuMillis` and `memoryBytes` leave out. Present only
   * when there are some; they count again on a node with a control plane reservation (ADR 0021).
   */
  readonly replaced?: Resources;
  /** Its volumes, an application's or a database's (ADR 0038, section 9). */
  readonly volumes?: VolumeLoad;
}

/** What the volumes of a node take of its disk, beside what they hold already. */
export interface VolumeLoad {
  /** What they have not used yet of their declared sizes, which the node keeps for them. */
  readonly unusedBytes: number;
  /** One that is mounted holds more than its declared size. */
  readonly overSize: boolean;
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
  listeningSince?: Date,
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
          listeningSince,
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
        ...(used?.servedLast ? { servedLast: true } : {}),
        volumes: [],
        // A node that reported no free disk is not checked (ADR 0022).
        ...withDiskFree(diskFree(node.facts['disk_free_bytes'])),
        // What the volumes were promised, and what builds may still take of the disk (ADR 0030).
        diskReservedBytes:
          (used?.volumes?.unusedBytes ?? 0) +
          Math.max(
            0,
            amount(node.facts['build_disk_bytes']) - amount(node.facts['build_disk_used_bytes']),
          ),
        ...(used?.volumes ? { volumeOverSize: used.volumes.overSize } : {}),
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
 * still count in `applications`, since the new release prefers the nodes that run the one it
 * replaces, and in `replaced`, which `schedulableNodes` counts on a node that hosts the control
 * plane (ADR 0021), except for a `recreate` deployment, which stops them first.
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

/** Marks the nodes that served the application being deployed last, when it is stopped. */
export function withLastServers(
  loads: ReadonlyMap<string, NodeLoad>,
  nodeIds: readonly string[],
): Map<string, NodeLoad> {
  const all = new Map(loads);
  for (const nodeId of nodeIds)
    all.set(nodeId, {
      ...(all.get(nodeId) ?? { cpuMillis: 0, memoryBytes: 0, applications: [] }),
      servedLast: true,
    });
  return all;
}

/** A stored volume, as the load of its node needs it. */
export interface PlacedVolume {
  readonly nodeId: string;
  readonly sizeBytes: number;
  /** Null before its server measured it: all of its size is then kept. */
  readonly usedBytes: number | null;
  /** Null for a database's, and once the application is deleted: then it is detached. */
  readonly applicationId: string | null;
  readonly detachedAt: Date | null;
  /** A restore writes to it, though nothing serves from it yet. */
  readonly filling?: boolean;
}

/**
 * Adds the volumes of each node to its load, a database's like an application's. A detached one
 * keeps its room while its application exists, so that a rollback which brings its entry back
 * always finds it; nothing writes again to one without an owner. Nor does a detached one past its
 * size close the node: it does not grow, and no configuration names it to raise that size.
 */
export function withVolumes(
  loads: ReadonlyMap<string, NodeLoad>,
  volumes: readonly PlacedVolume[],
): Map<string, NodeLoad> {
  const all = new Map(loads);
  for (const { nodeId, ...volume } of volumes) {
    const attached = volume.detachedAt === null;
    const promised = attached || volume.applicationId !== null || volume.filling === true;
    const load = all.get(nodeId) ?? { cpuMillis: 0, memoryBytes: 0, applications: [] };
    const { unusedBytes: before, overSize } = load.volumes ?? { unusedBytes: 0, overSize: false };
    all.set(nodeId, {
      ...load,
      volumes: {
        // Past what a number counts exactly, the scheduler would refuse the node's load itself.
        unusedBytes: Math.min(
          Number.MAX_SAFE_INTEGER,
          before + (promised ? unusedBytes(volume, volume.sizeBytes) : 0),
        ),
        overSize:
          overSize || (attached && usageLevel(volume.usedBytes, volume.sizeBytes) === 'over'),
      },
    });
  }
  return all;
}

/**
 * The volumes that placed releases declare and that are not recorded yet. Each is once its release
 * gets to it, after its image is pulled: until then, its room is promised by the placement itself,
 * and given back with it. Those of `placing` are left out, since its own request asks for them.
 */
export function unrecordedVolumes(
  placed: readonly {
    readonly nodeId: string;
    readonly applicationId: string | null;
    readonly config: ShipkeepConfig | null;
  }[],
  recorded: readonly { readonly applicationId: string | null; readonly name: string }[],
  placing?: string,
): PlacedVolume[] {
  const key = (applicationId: string, name: string) => `${applicationId} ${name}`;
  const known = new Set(
    recorded.flatMap(({ applicationId, name }) =>
      applicationId ? [key(applicationId, name)] : [],
    ),
  );
  const volumes = new Map<string, PlacedVolume>();
  for (const { nodeId, applicationId, config } of placed) {
    if (!applicationId || !config || applicationId === placing) continue;
    for (const [name, declared] of declaredSizes(config)) {
      const id = key(applicationId, name);
      if (known.has(id)) continue;
      const sizeBytes = Math.max(declared, volumes.get(id)?.sizeBytes ?? 0);
      volumes.set(id, { nodeId, sizeBytes, usedBytes: null, applicationId, detachedAt: null });
    }
  }
  return [...volumes.values()];
}

/**
 * The placement request of an image application's replicas (SPEC 2 `scale`, `resources`). It
 * reserves the limits the containers run under, defaults included. `stored` are those of its
 * volumes that exist already: they decide its server, and the others need their room (ADR 0038).
 */
export function placementRequest(
  applicationId: string,
  config: ShipkeepConfig,
  stored: readonly StoredVolume[] = [],
): PlacementRequest {
  return {
    app: applicationId,
    architectures: ARCHITECTURES,
    resources: resourceLimits(config),
    diskBytes: diskBudget(config),
    volumeBytes: addedVolumeBytes(config, stored),
    ...((config.volumes ?? []).some(({ name }) => !stored.some((volume) => volume.name === name))
      ? { newVolumes: true }
      : {}),
    labels: Object.fromEntries(
      Object.entries(config.scale?.placement?.labels ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
    ports: [],
    spread: config.scale?.placement?.spread ?? 'node',
    nodes: config.scale?.placement?.nodes ?? [],
    volumes: stored.map((volume) => volume.id),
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
