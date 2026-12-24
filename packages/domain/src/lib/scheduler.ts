import { InvalidInputError } from './errors.js';

/** Resource amounts in whole millicores and bytes. */
export interface Resources {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
}

/** What the scheduler needs to know about a node (SPEC 6); built from current node state. */
export interface SchedulableNode {
  readonly name: string;
  readonly status: string;
  readonly architecture: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly capacity: Resources;
  /** Sum of the limits of the workloads already placed on the node. */
  readonly reserved: Resources;
  /**
   * Replicas the deployment replaces that still run on the node until it ends, on a node that
   * reports a control plane reservation (ADR 0021). Elsewhere it is absent: the new release takes
   * the room of the one it replaces.
   */
  readonly surge?: Resources;
  readonly usedPorts: readonly number[];
  /** Apps with at least one replica on the node, those that the deployment replaces included. */
  readonly apps: readonly string[];
  /** The workload is stopped, and this node served it last. */
  readonly servedLast?: boolean;
  /** Ids of the volumes stored on the node. */
  readonly volumes: readonly string[];
  /**
   * The workload would not reach a managed database it refers to from the node (ADR 0038): the
   * database is on another one, and no private network joins them.
   */
  readonly databasesUnreachable?: boolean;
  /**
   * How many of the managed databases the workload refers to run on the node. Each query to one
   * elsewhere crosses the network, between two providers perhaps: absent, none does.
   */
  readonly databases?: number;
  /**
   * Free disk the node last reported, in bytes (ADR 0022); undefined when it reported none, in
   * which case its disk is not checked.
   */
  readonly diskFreeBytes?: number;
  /** Disk budgets and new volumes of the replicas this placement already put on the node. */
  readonly diskPlannedBytes?: number;
  /** What the volumes stored on the node have not used yet of their declared sizes (ADR 0038). */
  readonly diskReservedBytes?: number;
  /** A volume on the node holds more than its declared size: the node takes nothing new. */
  readonly volumeOverSize?: boolean;
  /**
   * Private addresses the application's environment has left on the node, where its replicas run
   * on the environment's routed network (ADR 0034): each replica placed there takes one. Absent
   * where they run on its plain network, in which case nothing is counted.
   */
  readonly freeAddresses?: number;
  /**
   * The environment runs on its routed network on the node, which cannot serve routed networks
   * now (ADR 0034): a replica placed there would be cut off from the others, so none is.
   */
  readonly privateNetworkUnready?: boolean;
}

/**
 * How far the CPU limits of a node's containers may add up beyond its CPU (ADR 0041): four times,
 * which is to say that each container reserves a quarter of its limit. CPU that nobody uses goes to
 * whoever asks, and too little of it slows a container down. Memory has no such factor: a container
 * that finds none is killed.
 */
export const CPU_OVERCOMMIT = 4;

/** Free disk left beside the budgets, for images, logs and the agent (ADR 0022). */
export const DISK_MARGIN_BYTES = 2 * 2 ** 30;

export interface PlacementRequest {
  readonly app: string;
  /** Architectures the image is published for. */
  readonly architectures: readonly string[];
  readonly resources: Resources;
  /** Disk budget of each replica (ADR 0022): checked against free disk, not reserved. */
  readonly diskBytes?: number;
  /**
   * Declared sizes of the volumes the workload creates where it is placed, and what it adds to
   * those that exist (ADR 0038, section 9): room the node must have left beside its promises.
   */
  readonly volumeBytes?: number;
  /** It creates a volume: something new, even for a workload that is there (ADR 0038, section 9). */
  readonly newVolumes?: boolean;
  /** Labels the node must carry with exactly these values. */
  readonly labels: Readonly<Record<string, string>>;
  /** Host ports the replica binds. */
  readonly ports: readonly number[];
  readonly spread: 'node' | 'none';
  /** Optional allow-list of node names (`placement.nodes`). Empty means any node. */
  readonly nodes: readonly string[];
  /**
   * Ids of the workload's volumes that exist already (ADR 0038): only a node that stores all of
   * them can take it. A volume it declares for the first time is left out, since it is created
   * where the workload is placed. One that no node stores, because its server is gone, leaves the
   * workload unplaced: elsewhere it would start on an empty volume.
   */
  readonly volumes?: readonly string[];
}

export const PLACEMENT_REJECTIONS = [
  'not_ready',
  'architecture',
  'labels',
  'not_allowed',
  'cpu',
  'memory',
  'surge',
  'disk',
  'volume_over_size',
  'ports',
  'volume',
  'volumes_split',
  'databases',
  'addresses',
  'private_network',
] as const;
export type PlacementRejection = (typeof PLACEMENT_REJECTIONS)[number];

export function describeRejection(code: PlacementRejection, nodeName: string): string {
  switch (code) {
    case 'not_ready':
      return `${nodeName} is not ready`;
    case 'architecture':
      return `${nodeName} has an architecture the image does not support`;
    case 'labels':
      return `${nodeName} does not have the required labels`;
    case 'not_allowed':
      return `${nodeName} is outside the allowed node list`;
    case 'volume':
      return `${nodeName} holds none of the workload's volumes`;
    case 'volumes_split':
      return `${nodeName} holds only some of the workload's volumes, which must all be on one server`;
    case 'databases':
      return `${nodeName} does not reach the databases the workload refers to`;
    case 'cpu':
      return `${nodeName} does not have enough free CPU`;
    case 'memory':
      return `${nodeName} does not have enough free memory`;
    case 'surge':
      return `${nodeName} cannot fit both releases alongside the control plane reservation`;
    case 'disk':
      return `${nodeName} does not have enough disk space for the replica and the required margin`;
    case 'volume_over_size':
      return `${nodeName} holds a volume that has grown past its size, and takes nothing new until that size is raised or the volume reduced`;
    case 'ports':
      return `${nodeName} already uses a required host port`;
    case 'addresses':
      return `${nodeName} has no private address left for this environment, counting those the replicas being replaced keep until the switch and those not yet freed`;
    case 'private_network':
      return `${nodeName} runs this environment on its routed network, which it cannot serve now`;
  }
}

export type PlacementDecision =
  | { readonly placed: true; readonly node: string }
  | {
      readonly placed: false;
      /** Why each node was rejected, by node name, for operator explanations. */
      readonly rejections: Readonly<Record<string, PlacementRejection>>;
    };

/**
 * SPEC 6 placement of one replica. Pure and deterministic: the result depends only on the
 * values given, never on the order of `nodes`.
 *
 * A node that runs the workload, or ran it until it was stopped, comes before any other: its
 * domains point there, and a server routes to its own replicas only. A deployment that moved it
 * would take them down.
 */
export function placeReplica(
  request: PlacementRequest,
  nodes: readonly SchedulableNode[],
): PlacementDecision {
  return decide(request, nodes, hosts(request, nodes));
}

/** The nodes where the workload ran before the placement. */
function hosts(request: PlacementRequest, nodes: readonly SchedulableNode[]): ReadonlySet<string> {
  return new Set(nodes.filter((node) => node.apps.includes(request.app)).map(({ name }) => name));
}

function decide(
  request: PlacementRequest,
  nodes: readonly SchedulableNode[],
  ran: ReadonlySet<string>,
  /** The nodes that this placement already gave a replica. */
  taken: ReadonlySet<string> = new Set(),
): PlacementDecision {
  assertRequest(request);
  for (const node of nodes) assertNode(node);
  const names = new Set<string>();
  for (const node of nodes) {
    if (names.has(node.name)) throw invalid('Node names must be unique.');
    names.add(node.name);
  }
  const rejections: Record<string, PlacementRejection> = {};
  const eligible: SchedulableNode[] = [];
  for (const node of nodes) {
    const rejection = reject(request, node, ran.has(node.name));
    if (rejection) rejections[node.name] = rejection;
    else eligible.push(node);
  }
  const rank = ({ name, servedLast }: SchedulableNode): number => {
    if (taken.has(name)) return request.spread === 'node' ? 2 : 1;
    return ran.has(name) || servedLast === true ? 0 : 1;
  };
  const best = eligible.sort((a, b) => rank(a) - rank(b) || compare(a, b)).at(0);
  return best ? { placed: true, node: best.name } : { placed: false, rejections };
}

/**
 * Places `replicas` replicas one after another, each seeing the reservations, ports and spread of
 * the previous ones. Each node that runs the workload keeps one first, as in `placeReplica`; the
 * others are spread, or go where there is most room. Stops at the first replica that cannot be
 * placed, and says why each node refused it, in the state the previous replicas left: not the
 * state before them.
 */
export function placeReplicas(
  request: PlacementRequest,
  replicas: number,
  nodes: readonly SchedulableNode[],
): {
  readonly nodes: readonly string[];
  readonly unplaced: number;
  readonly rejections?: Readonly<Record<string, PlacementRejection>>;
} {
  if (!Number.isSafeInteger(replicas) || replicas < 0 || replicas > 1000)
    throw invalid('Replicas must be an integer from 0 to 1000.');
  // The replicas placed here do not make a new workload one that was there already.
  const ran = hosts(request, nodes);
  let state = [...nodes];
  const placed: string[] = [];
  for (let index = 0; index < replicas; index++) {
    const decision = decide(request, state, ran, new Set(placed));
    if (!decision.placed)
      return { nodes: placed, unplaced: replicas - index, rejections: decision.rejections };
    placed.push(decision.node);
    state = state.map((node) =>
      node.name === decision.node
        ? {
            ...node,
            reserved: {
              cpuMillis: node.reserved.cpuMillis + request.resources.cpuMillis,
              memoryBytes: node.reserved.memoryBytes + request.resources.memoryBytes,
            },
            usedPorts: [...node.usedPorts, ...request.ports],
            diskPlannedBytes:
              (node.diskPlannedBytes ?? 0) + (request.diskBytes ?? 0) + (request.volumeBytes ?? 0),
            ...(node.freeAddresses === undefined ? {} : { freeAddresses: node.freeAddresses - 1 }),
          }
        : node,
    );
  }
  return { nodes: placed, unplaced: 0 };
}

/**
 * The servers to wait for before placing these replicas: a suspect one missed a few heartbeats, and
 * within a minute it is ready again or down (SPEC 5.2). Those that run the workload, or ran it until
 * it was stopped, are waited for, since a server that is only quiet still serves it and its domains
 * point there; so is any other when no ready server can take the workload. None when it would not
 * fit even then.
 */
export function awaitedServers(
  request: PlacementRequest,
  replicas: number,
  nodes: readonly SchedulableNode[],
): string[] {
  const suspect = new Set(
    nodes.filter(({ status }) => status === 'suspect').map(({ name }) => name),
  );
  if (!suspect.size) return [];
  const heard = nodes.map((node) => (suspect.has(node.name) ? { ...node, status: 'ready' } : node));
  const later = placeReplicas(request, replicas, heard);
  if (later.unplaced > 0) return [];
  const chosen = [...new Set(later.nodes)].filter((name) => suspect.has(name));
  const own = nodes.some(
    ({ name, apps, servedLast }) =>
      chosen.includes(name) && (apps.includes(request.app) || servedLast === true),
  );
  return own || placeReplicas(request, replicas, nodes).unplaced > 0 ? chosen : [];
}

/** Why each server that runs the workload, and gets none of its replicas, could not keep one. */
export function leftServers(
  request: PlacementRequest,
  nodes: readonly SchedulableNode[],
  placed: readonly string[],
): Record<string, PlacementRejection> {
  const left: Record<string, PlacementRejection> = {};
  for (const node of nodes) {
    if (placed.includes(node.name) || !(node.apps.includes(request.app) || node.servedLast))
      continue;
    // It could have: the workload has fewer replicas than servers now.
    const why = reject(request, node, node.apps.includes(request.app));
    if (why) left[node.name] = why;
  }
  return left;
}

function reject(
  request: PlacementRequest,
  node: SchedulableNode,
  ran: boolean,
): PlacementRejection | undefined {
  // First, since nothing else about a node could make up for a missing volume: the reasons then
  // name the server that stores the volumes, and why it cannot take the workload.
  const volumes = request.volumes ?? [];
  const stored = volumes.filter((volume) => node.volumes.includes(volume)).length;
  if (stored < volumes.length) return stored === 0 ? 'volume' : 'volumes_split';
  if (node.databasesUnreachable === true) return 'databases';
  if (node.status !== 'ready') return 'not_ready';
  if (!request.architectures.includes(node.architecture)) return 'architecture';
  if (Object.entries(request.labels).some(([key, value]) => node.labels[key] !== value))
    return 'labels';
  if (request.nodes.length > 0 && !request.nodes.includes(node.name)) return 'not_allowed';
  // A capacity of zero means the node reported none: it has no room, even for a replica that
  // reserves nothing. It is a reason to skip the node, never to refuse the others.
  // Docker refuses a container whose own limit is above the CPUs of its machine, however little the
  // others there use, so no limit goes beyond the node's CPU.
  const cpuRoom = node.capacity.cpuMillis * CPU_OVERCOMMIT;
  if (
    node.capacity.cpuMillis === 0 ||
    request.resources.cpuMillis > node.capacity.cpuMillis ||
    node.reserved.cpuMillis + request.resources.cpuMillis > cpuRoom
  )
    return 'cpu';
  if (
    node.capacity.memoryBytes === 0 ||
    node.reserved.memoryBytes + request.resources.memoryBytes > node.capacity.memoryBytes
  )
    return 'memory';
  // On a node that hosts the control plane, both releases run together during switch-then-drain.
  const surge = node.surge ?? { cpuMillis: 0, memoryBytes: 0 };
  if (
    node.reserved.cpuMillis + surge.cpuMillis + request.resources.cpuMillis > cpuRoom ||
    node.reserved.memoryBytes + surge.memoryBytes + request.resources.memoryBytes >
      node.capacity.memoryBytes
  )
    return 'surge';
  // A workload whose volumes are there, or that ran there before this placement, replaces itself:
  // it takes no promised room and adds nothing, so neither what others were promised nor a volume
  // past its size holds back its next release (ADR 0038). Otherwise a warning about a disk would
  // stop its repairs. A volume it creates is something new all the same.
  const added = request.volumeBytes ?? 0;
  const settled = volumes.length > 0 || ran;
  if (node.volumeOverSize === true && (!settled || request.newVolumes === true))
    return 'volume_over_size';
  // Free disk must hold the replica's budget, its new volumes, what is already planned there, what
  // the node's volumes may still write, and a margin.
  const reserved = settled && added === 0 ? 0 : (node.diskReservedBytes ?? 0);
  if (
    (request.diskBytes !== undefined || request.volumeBytes !== undefined) &&
    node.diskFreeBytes !== undefined &&
    node.diskFreeBytes -
      reserved -
      (node.diskPlannedBytes ?? 0) -
      (request.diskBytes ?? 0) -
      added <
      DISK_MARGIN_BYTES
  )
    return 'disk';
  if (request.ports.some((port) => node.usedPorts.includes(port))) return 'ports';
  if (node.privateNetworkUnready === true) return 'private_network';
  if (node.freeAddresses !== undefined && node.freeAddresses < 1) return 'addresses';
  return undefined;
}

/** The node with the most room first, then by name. */
function compare(a: SchedulableNode, b: SchedulableNode): number {
  return (
    (b.databases ?? 0) - (a.databases ?? 0) ||
    ratio(
      a.reserved.memoryBytes,
      a.capacity.memoryBytes,
      b.reserved.memoryBytes,
      b.capacity.memoryBytes,
    ) ||
    ratio(a.reserved.cpuMillis, a.capacity.cpuMillis, b.reserved.cpuMillis, b.capacity.cpuMillis) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  );
}

/** Exact comparison of usedA/totalA and usedB/totalB, without floating-point rounding. */
function ratio(usedA: number, totalA: number, usedB: number, totalB: number): number {
  const left = BigInt(usedA) * BigInt(totalB);
  const right = BigInt(usedB) * BigInt(totalA);
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertRequest(request: PlacementRequest): void {
  // Widened on purpose: requests come from configuration and must be checked at runtime.
  const spread: string = request.spread;
  if (
    !request.app ||
    request.architectures.length === 0 ||
    !validResources(request.resources) ||
    !optionalAmount(request.diskBytes) ||
    !optionalAmount(request.volumeBytes) ||
    !request.ports.every(validPort) ||
    new Set(request.ports).size !== request.ports.length ||
    request.volumes?.includes('') ||
    new Set(request.volumes).size !== (request.volumes?.length ?? 0) ||
    (spread !== 'node' && spread !== 'none')
  )
    throw invalid('Invalid placement request.');
}
function assertNode(node: SchedulableNode): void {
  if (
    !node.name ||
    !validResources(node.capacity) ||
    !validResources(node.reserved) ||
    (node.surge !== undefined && !validResources(node.surge)) ||
    !optionalAmount(node.diskFreeBytes) ||
    !optionalAmount(node.diskPlannedBytes) ||
    !optionalAmount(node.diskReservedBytes) ||
    !optionalAmount(node.freeAddresses) ||
    !node.usedPorts.every(validPort)
  )
    throw invalid(`Invalid scheduling state for node ${node.name || '(unnamed)'}.`);
}
function validResources(value: Resources): boolean {
  return [value.cpuMillis, value.memoryBytes].every(
    (amount) => Number.isSafeInteger(amount) && amount >= 0,
  );
}
function optionalAmount(value: number | undefined): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}
function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}
function invalid(message: string): InvalidInputError {
  return new InvalidInputError('invalid_placement', message);
}
