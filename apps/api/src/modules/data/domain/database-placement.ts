import {
  ConflictError,
  describeRejection,
  type PlacementRejection,
  type PlacementRequest,
  placeReplica,
  type SchedulableNode,
} from '@shipkeep/domain';

import {
  agentsWithoutDatabases,
  type Database,
  type DatabaseSize,
  LAYER_BYTES,
  outdatedAgents,
  sameLimits,
  type ServerRefusal,
} from './database';
import type { Unfit } from './image-requirements';

/** A server as placement sees it, with whether its agent runs databases. */
export type DatabaseServer = SchedulableNode & {
  readonly runsDatabases: boolean;
  /** Why this engine cannot run there, whatever its room. */
  readonly unfit?: Unfit | undefined;
};

type SizedDatabase = Pick<Database, 'id' | 'cpuMillis' | 'memoryBytes' | 'diskBytes'>;

/** The official images of the catalogue hold both. */
const ARCHITECTURES = ['amd64', 'arm64'] as const;

/**
 * The server of a new database: the one given, or the one the scheduler ranks first. Its disk is
 * checked against what the server has left once the volumes it holds have all they were promised,
 * with the margin of ADR 0022; its volume then keeps its own. Refuses with every server's reason, in
 * words, and as `servers` for an interface that has its own.
 */
export function placeDatabase(
  database: SizedDatabase,
  servers: readonly DatabaseServer[],
  given?: string,
): string {
  const wanted = servers.filter((server) => given === undefined || server.name === given);
  const outdated = wanted.filter((server) => !server.runsDatabases).map(({ name }) => name);
  const unfit = wanted.flatMap(({ name, runsDatabases, unfit }) =>
    runsDatabases && unfit ? [{ name, ...unfit }] : [],
  );
  const able = wanted.filter((server) => server.runsDatabases && server.unfit === undefined);
  const placed = placeReplica(request(database), able);
  if (placed.placed) return placed.node;
  if (outdated.length && outdated.length === wanted.length) throw agentsWithoutDatabases(outdated);
  const reasons = [
    ...Object.entries(placed.rejections).map(([node, why]) => describeRejection(why, node)),
    ...unfit.map(({ name, why }) => `${name} ${why}`),
    ...outdated.map((node) => `${node} has an agent too old to run databases: upgrade it`),
  ];
  throw new ConflictError(
    'database_not_placed',
    reasons.length
      ? `No server can run this database: ${reasons.join('; ')}.`
      : 'No server runs databases: add one on the Servers page.',
    {
      servers: [
        ...Object.entries(placed.rejections).map(([name, reason]): ServerRefusal => ({
          name,
          reason,
        })),
        ...unfit.map(({ name, reason }): ServerRefusal => ({ name, reason })),
        ...outdatedAgents(outdated),
      ],
    },
  );
}

/** Why that server takes no database of this size now, beside all it holds; undefined if it does. */
export function refusal(
  database: SizedDatabase,
  server: SchedulableNode,
): PlacementRejection | undefined {
  const placed = placeReplica(request(database), [server]);
  return placed.placed ? undefined : placed.rejections[server.name];
}

/**
 * Refuses the new size of a database that its server has no room for, before anything stops. The
 * container replaces the one there is, whose room is therefore free, and the volume only takes what
 * the server did not keep for it yet. One that grows in nothing is never refused: it gives room back,
 * also on a server that has less than it once had.
 */
export function assertRoomToGrow(
  database: SizedDatabase,
  size: DatabaseSize,
  volume: { readonly id: string; readonly usedBytes: number | null },
  server: SchedulableNode | undefined,
  serverName: string,
): void {
  const used = volume.usedBytes ?? 0;
  const unused = (bytes: number) => Math.max(0, bytes - used);
  const added = Math.max(0, unused(size.diskBytes) - unused(database.diskBytes));
  const limits = !sameLimits(database, size);
  if (!added && size.cpuMillis <= database.cpuMillis && size.memoryBytes <= database.memoryBytes)
    return;
  // A machine that now runs the control plane alone is no server of applications any more.
  let why: PlacementRejection | undefined = 'not_allowed';
  if (server) {
    const { id: app, ...resources } = database;
    const placed = placeReplica(
      {
        ...request({ ...resources, ...size, id: app }),
        // Another container is only made for other limits.
        diskBytes: limits ? LAYER_BYTES : 0,
        volumeBytes: added,
        volumes: [volume.id],
      },
      [
        {
          ...server,
          volumes: [...server.volumes, volume.id],
          reserved: {
            cpuMillis: Math.max(0, server.reserved.cpuMillis - database.cpuMillis),
            memoryBytes: Math.max(0, server.reserved.memoryBytes - database.memoryBytes),
          },
        },
      ],
    );
    why = placed.placed ? undefined : placed.rejections[server.name];
  }
  if (why)
    throw new ConflictError(
      'database_not_placed',
      `The database stays on its server, which has no room for this size: ${describeRejection(why, serverName)}.`,
      { servers: [{ name: serverName, reason: why } satisfies ServerRefusal] },
    );
}

function request({ id, cpuMillis, memoryBytes, diskBytes }: SizedDatabase): PlacementRequest {
  return {
    app: id,
    architectures: ARCHITECTURES,
    resources: { cpuMillis, memoryBytes },
    diskBytes: LAYER_BYTES,
    volumeBytes: diskBytes,
    labels: {},
    ports: [],
    spread: 'none',
    nodes: [],
  };
}
