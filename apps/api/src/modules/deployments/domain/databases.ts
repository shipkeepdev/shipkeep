import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { ConflictError, type PlacementRejection } from '@shipkeep/domain';

import { acceptsConnections, type DatabaseState, runsDatabases } from '../../data/domain/database';

import type { NodeView } from './placement';
import type { ServerNetwork } from './private-addresses';
import { LACKS } from './volumes';

/** A managed database of the environment that a configuration may refer to (ADR 0038). */
export interface ReferencedDatabase {
  readonly name: string;
  readonly state: DatabaseState;
  readonly nodeId: string;
  readonly serverName: string;
  readonly serverRemoved: boolean;
  readonly allocationId: string;
}

/** Why an application does not reach a database that a restore moved to another server. */
export const APART_REASONS = [
  'deployment_failed',
  'maintenance',
  'quota',
  // Its own volumes are on another server.
  'volumes',
  // The server of the database has no room left for it.
  'room',
  // The server it runs on does not answer, and nothing can be moved from there.
  'server_away',
  'other',
] as const;
export interface LeftBehind {
  readonly id: string;
  readonly name: string;
  readonly reason: (typeof APART_REASONS)[number];
  readonly message: string;
}

/** Its routes and containers there would outlive it: a deployment waits for them, then fails. */
export function onServerAway(serverName: string): Pick<LeftBehind, 'reason' | 'message'> {
  return {
    reason: 'server_away',
    message: `It runs on ${serverName}, which does not answer. It is deployed again by itself once that server is back, or removed from Shipkeep.`,
  };
}

/** Why an application cannot be deployed again now: a closed reason, and the sentence. */
export interface RedeployRefusal {
  readonly reason: 'maintenance' | 'quota' | 'other';
  readonly message: string;
}

/** Those a sentence says another way. */
const STATES: Partial<Record<DatabaseState, string>> = {
  creating: 'being created',
  updating: 'being updated',
  resizing: 'being resized',
  deleting: 'being deleted',
};

/** `databases`: the database each variable gets the connection string of. */
export function databaseReferences(
  config: ShipkeepConfig,
): readonly { readonly ref: string; readonly env: string }[] {
  return config.databases ?? [];
}

/**
 * Refuses a deployment that refers to a database the environment does not have, as for a secret
 * that is not set, or to one that does not run: the release would fail on its first query.
 */
export function assertDatabasesRun(
  config: ShipkeepConfig,
  existing: readonly ReferencedDatabase[],
): void {
  const refs = [...new Set(databaseReferences(config).map(({ ref }) => ref))];
  const missing = refs.filter((ref) => !existing.some(({ name }) => name === ref));
  if (missing.length) throw databasesMissing(missing);
  const down = existing.filter(
    ({ name, state, serverRemoved }) =>
      refs.includes(name) && (!acceptsConnections(state) || serverRemoved),
  );
  if (down.length)
    throw new ConflictError(
      'databases_not_running',
      `The configuration refers to ${down
        .map(
          ({ name, state, serverRemoved }) =>
            `${name}, ${serverRemoved ? 'whose server was removed' : `which is ${STATES[state] ?? state}`}`,
        )
        .join(', and ')}. Deploy once it runs.`,
      { databases: down.map(({ name }) => name) },
    );
}

export function databasesMissing(missing: readonly string[]): ConflictError {
  return new ConflictError(
    'databases_missing',
    `The configuration refers to ${missing.join(', ')}, and the environment has no such database. Create it, then deploy.`,
    { missing },
  );
}

/**
 * The servers that reach every database the application refers to: the one that holds it, and the
 * others where both are on the environment's routed network (ADR 0034), `routed` being the
 * databases that have an address on it. Another server also needs an agent that hides a database's
 * password in the logs.
 */
export function reachesDatabases(
  node: Pick<NodeView, 'id' | 'facts'>,
  network: ServerNetwork | undefined,
  databases: readonly ReferencedDatabase[],
  routed: (database: ReferencedDatabase) => boolean,
): boolean {
  return databases.every(
    (database) =>
      database.nodeId === node.id ||
      (network?.kind === 'routed' &&
        routed(database) &&
        runsDatabases(node.facts['agent_version'])),
  );
}

/**
 * Why an application was placed nowhere, when a database is the reason: without the private
 * network it runs on the database's server alone, so only that one matters. Undefined when every
 * database is reached through the private network.
 */
export function databasesRefusal(
  databases: readonly ReferencedDatabase[],
  routed: (database: ReferencedDatabase) => boolean,
  rejections: Readonly<Record<string, PlacementRejection>>,
  explain: (why: PlacementRejection) => string,
): string | undefined {
  const pins = databases.filter((database) => !routed(database));
  if (!pins.length) return undefined;
  const servers = new Set(pins.map(({ serverName }) => serverName));
  if (servers.size > 1)
    return `This application refers to databases of different servers (${pins.map(({ name, serverName }) => `${name} on ${serverName}`).join(', ')}), and without the private network no server reaches them all.`;
  const server = pins[0].serverName;
  const names = pins.map(({ name }) => name).join(' and ');
  const why = rejections[server] as PlacementRejection | undefined;
  return `This application refers to ${names} on ${server}. Without the private network it runs only there, and that server cannot take it now: ${why ? (LACKS[why] ?? explain(why)) : 'it runs no application'}.`;
}
