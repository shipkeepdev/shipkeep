import {
  ConflictError,
  describeRejection,
  placeReplica,
  type SchedulableNode,
} from '@shipkeep/domain';

import {
  agentsWithoutDatabases,
  type Database,
  LAYER_BYTES,
  outdatedAgents,
  type ServerRefusal,
} from './database';

/** A server as placement sees it, with whether its agent runs databases. */
export type DatabaseServer = SchedulableNode & { readonly runsDatabases: boolean };

/** The official images of the catalogue hold both. */
const ARCHITECTURES = ['amd64', 'arm64'] as const;

/**
 * The server of a new database: the one given, or the one the scheduler ranks first. Its disk is
 * checked against what the server has left once the volumes it holds have all they were promised,
 * with the margin of ADR 0022; its volume then keeps its own. Refuses with every server's reason, in
 * words, and as `servers` for an interface that has its own.
 */
export function placeDatabase(
  database: Pick<Database, 'id' | 'cpuMillis' | 'memoryBytes' | 'diskBytes'>,
  servers: readonly DatabaseServer[],
  given?: string,
): string {
  const wanted = servers.filter((server) => given === undefined || server.name === given);
  const outdated = wanted.filter((server) => !server.runsDatabases).map(({ name }) => name);
  const able = wanted.filter((server) => server.runsDatabases);
  const placed = placeReplica(
    {
      app: database.id,
      architectures: ARCHITECTURES,
      resources: { cpuMillis: database.cpuMillis, memoryBytes: database.memoryBytes },
      diskBytes: LAYER_BYTES,
      volumeBytes: database.diskBytes,
      labels: {},
      ports: [],
      spread: 'none',
      nodes: [],
    },
    able,
  );
  if (placed.placed) return placed.node;
  if (!able.length && outdated.length) throw agentsWithoutDatabases(outdated);
  const reasons = [
    ...Object.entries(placed.rejections).map(([node, why]) => describeRejection(why, node)),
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
        ...outdatedAgents(outdated),
      ],
    },
  );
}
