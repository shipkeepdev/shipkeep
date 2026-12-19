import {
  ConflictError,
  describeRejection,
  type PlacementRejection,
  type PlacementRequest,
  placeReplica,
  type SchedulableNode,
} from '@shipkeep/domain';

import { agentsWithoutDatabases, type Database, LAYER_BYTES } from './database';

/** A server as placement sees it, with whether its agent runs databases. */
export type DatabaseServer = SchedulableNode & {
  readonly runsDatabases: boolean;
  /** Why this engine cannot run there, whatever its room, after the server's name. */
  readonly unfit?: string | undefined;
};

type SizedDatabase = Pick<Database, 'id' | 'cpuMillis' | 'memoryBytes' | 'diskBytes'>;

/** The official images of the catalogue hold both. */
const ARCHITECTURES = ['amd64', 'arm64'] as const;

/**
 * The server of a new database: the one given, or the one the scheduler ranks first. Its disk is
 * checked against what the server has left once the volumes it holds have all they were promised,
 * with the margin of ADR 0022; its volume then keeps its own. Refuses with every server's reason.
 */
export function placeDatabase(
  database: SizedDatabase,
  servers: readonly DatabaseServer[],
  given?: string,
): string {
  const wanted = servers.filter((server) => given === undefined || server.name === given);
  const outdated = wanted.filter((server) => !server.runsDatabases).map(({ name }) => name);
  const unfit = wanted.filter((server) => server.runsDatabases && server.unfit !== undefined);
  const able = wanted.filter((server) => server.runsDatabases && server.unfit === undefined);
  const placed = placeReplica(request(database), able);
  if (placed.placed) return placed.node;
  if (outdated.length && outdated.length === wanted.length) throw agentsWithoutDatabases(outdated);
  const reasons = [
    ...Object.entries(placed.rejections).map(([node, why]) => describeRejection(why, node)),
    ...unfit.map((server) => `${server.name} ${server.unfit ?? ''}`),
    ...outdated.map((node) => `${node} has an agent too old to run databases: upgrade it`),
  ];
  throw new ConflictError(
    'database_not_placed',
    reasons.length
      ? `No server can run this database: ${reasons.join('; ')}.`
      : 'No server runs databases: add one on the Servers page.',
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
