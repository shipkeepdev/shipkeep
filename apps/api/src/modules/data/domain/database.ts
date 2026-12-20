import {
  ConflictError,
  InvalidInputError,
  type PlacementRejection,
  Secret,
} from '@shipkeep/domain';

import { compareVersions, parseReleaseVersion } from '../../fleet/domain/agent-upgrade';

import type { RotationProblem } from './database-rotation';
import { type DatabaseEngine as EngineEntry, ENGINES } from './engine-catalogue';
import { ENGINE_DATABASE, engineRuntime, leastDiskPercent } from './engine-runtime';

export { ENGINE_DATABASE };

/**
 * What a managed database does (ADR 0038, section 2). An operation is under way in the first ten:
 * it ends in `running`, `stopped`, or `failed` with its reason; a deletion ends with the database.
 * One that is `restoring` is created from a backup, and serves nobody before it holds all of it.
 * One that is `switching` moves to the volume a restore in place filled beside it.
 */
export const DATABASE_STATES = [
  'creating',
  'restoring',
  'starting',
  'restarting',
  'stopping',
  'updating',
  'resizing',
  'rotating',
  'switching',
  'deleting',
  'running',
  'stopped',
  'failed',
] as const;
export type DatabaseState = (typeof DATABASE_STATES)[number];
export type UnderwayState = Extract<
  DatabaseState,
  | 'creating'
  | 'restoring'
  | 'starting'
  | 'restarting'
  | 'stopping'
  | 'updating'
  | 'resizing'
  | 'rotating'
  | 'switching'
  | 'deleting'
>;
const UNDERWAY: ReadonlySet<DatabaseState> = new Set<UnderwayState>([
  'creating',
  'restoring',
  'starting',
  'restarting',
  'stopping',
  'updating',
  'resizing',
  'rotating',
  'switching',
  'deleting',
]);

export interface DatabaseTarget {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

/** What its server keeps for a database: the limits of its container, and the room of its volume. */
export interface DatabaseSize {
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

/** A managed database as stored, with its container's place and its volume. */
export interface Database extends DatabaseTarget, DatabaseSize {
  readonly id: string;
  readonly name: string;
  readonly engine: string;
  readonly major: string;
  /** The catalogue's image it runs, by tag and digest. */
  readonly image: string;
  /** The disk it was created with, once it has another; null until then. */
  readonly createdDiskBytes: number | null;
  readonly state: DatabaseState;
  /** Why the last operation failed; null in every other state. */
  readonly failure: string | null;
  /** Counts its operations: each one asks its server under keys of its own. */
  readonly operation: number;
  readonly operationAt: Date;
  /** While an update is under way: what runs again when `image` does not. */
  readonly previousImage: string | null;
  /** Why the last update was undone, until the next one. */
  readonly updateFailure: string | null;
  /** While a resize is under way: the size it goes back to when the new container does not run. */
  readonly previousSize: DatabaseSize | null;
  /** Why the last resize was undone, until the next one. */
  readonly resizeFailure: string | null;
  /** The rotation under way, or the last one, removes the old password first: it leaked. */
  readonly rotationCuts: boolean;
  /** Why the last rotation did not finish, until the next one. */
  readonly rotationFailure: string | null;
  readonly rotationProblem: RotationProblem | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Where its one container runs. */
export interface DatabasePlace {
  readonly allocationId: string;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly nodeRemoved: boolean;
  readonly container: string;
  readonly volumeId: string;
  /** Its volume's name in Docker, on that server. */
  readonly volume: string;
  /** Its server answered once that it has the volume: without it, the data is gone. */
  readonly volumeMade: boolean;
}

/** The keys of an operation's actions start with this; the rest is the step. */
export function operationKey(database: Pick<Database, 'id' | 'operation'>): string {
  return `db:${database.id}:${String(database.operation)}:`;
}

export function isUnderway(state: DatabaseState): state is UnderwayState {
  return UNDERWAY.has(state);
}

/** Its engine runs and takes its applications: a rotation stops nothing. */
export function acceptsConnections(state: DatabaseState): boolean {
  return state === 'running' || state === 'rotating';
}

export type DatabaseOperation =
  'start' | 'stop' | 'restart' | 'update' | 'resize' | 'rotate' | 'delete';

/**
 * The state an operation asked by a person puts the database in. A failed database starts or stops
 * again: whatever its last operation left, the next one puts its container right. `unrestored`: it
 * was created from a backup, which it does not hold yet.
 */
export function ask(
  state: DatabaseState,
  operation: DatabaseOperation,
  unrestored = false,
): UnderwayState {
  if (isUnderway(state)) throw databaseBusy(state);
  // Whatever its last operation left, its container and its volume can go.
  if (operation === 'delete') return 'deleting';
  const refused = (message: string) => new ConflictError(`database_${state}`, message, { state });
  if (operation === 'start') {
    if (state === 'running') throw refused('The database already runs.');
    // Started without its backup, it would serve applications an empty database.
    return unrestored ? 'restoring' : 'starting';
  }
  if (state === 'stopped')
    throw refused(
      operation === 'stop'
        ? 'The database is already stopped.'
        : 'The database is stopped: start it.',
    );
  if (operation === 'stop') return 'stopping';
  if (state === 'failed') throw refused('The last operation of the database failed: start it.');
  return (
    { update: 'updating', resize: 'resizing', rotate: 'rotating', restart: 'restarting' } as const
  )[operation];
}

/** One operation at a time for each database, the restore beside it included. */
export function databaseBusy(state?: DatabaseState): ConflictError {
  return new ConflictError(
    'database_busy',
    'Another operation of this database is under way. Try again once it has ended.',
    state === undefined ? {} : { state },
  );
}

/**
 * What its server would answer (`copy_running`), said before anything is asked of it: a copy that
 * loses its database fails, and the stop would wait for as long as the copy lasts.
 */
export function copyRunning(): ConflictError {
  return new ConflictError(
    'copy_running',
    'A backup or a restore of this database is running. Wait until it ends, or cancel it, then try again.',
  );
}

/** Where an operation that went well leaves the database. */
export function outcomeOf(state: UnderwayState): 'running' | 'stopped' {
  return state === 'stopping' ? 'stopped' : 'running';
}

/** The version an image of the catalogue holds, as its tag says it. */
export function imageVersion(image: string): string | null {
  return /:(\d+(?:\.\d+)*)/.exec(image.replace(/@.*/, ''))?.[1] ?? null;
}

/**
 * The catalogue's image for the major of a database, when it is newer than the one it runs: a later
 * minor, or the same one built again. Null otherwise, so that a control plane which went back to an
 * older release proposes no older engine.
 */
export function newerImage({
  engine,
  major,
  image,
}: Pick<Database, 'engine' | 'major' | 'image'>): string | null {
  const offered = ENGINES.find(({ id }) => id === engine)?.versions.find(
    (version) => version.major === major,
  )?.image;
  if (offered === undefined || offered === image) return null;
  const parts = (text: string) => (imageVersion(text) ?? '0').split('.').map(Number);
  const [now, next] = [parts(image), parts(offered)];
  for (let index = 0; index < Math.max(now.length, next.length); index++) {
    const change = (next[index] ?? 0) - (now[index] ?? 0);
    if (change !== 0) return change > 0 ? offered : null;
  }
  return offered;
}

/** What a person chooses for a new database; anything left out takes the ADR's default. */
export interface DatabaseRequest extends Partial<DatabaseSize> {
  readonly name: string;
  readonly engine: string;
  readonly major?: string;
}

const MiB = 2 ** 20;
const GiB = 2 ** 30;
/** The agent takes at most 256 CPUs and 1 TiB. An engine may need more than the least (the catalogue). */
export const DATABASE_LIMITS = {
  cpuMillis: { min: 100, max: 256_000, default: 1000 },
  memoryBytes: { min: 256 * MiB, max: 1024 * GiB, default: GiB },
  diskBytes: { min: GiB, max: 1024 * GiB, default: 10 * GiB },
} as const;

/** As an application's: both are names on the environment's network. */
export const DATABASE_NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

export type NewDatabase = Pick<
  Database,
  'name' | 'engine' | 'major' | 'image' | 'cpuMillis' | 'memoryBytes' | 'diskBytes'
>;

const invalidSize = (message: string) => new InvalidInputError('invalid_database_size', message);

/** One amount of a database's size, between the limits of every database and those of its engine. */
function amountFor(engine: EngineEntry, name: keyof DatabaseSize, value: number): number {
  const limit = { ...DATABASE_LIMITS[name] };
  if (name === 'memoryBytes') limit.min = Math.max(limit.min, engine.minMemoryBytes);
  if (name === 'diskBytes') limit.min = Math.max(limit.min, engine.minDiskBytes ?? 0);
  if (!Number.isSafeInteger(value) || value < limit.min || value > limit.max)
    throw invalidSize(
      `${name} is a whole number from ${String(limit.min)} to ${String(limit.max)} for ${engine.name}.`,
    );
  return value;
}

/** What an engine that keeps its data in memory needs of the disk for that much of it. */
function leastDiskBytes({ id }: EngineEntry, memoryBytes: number): number {
  return Math.ceil((memoryBytes * (leastDiskPercent(id) ?? 0)) / 100);
}
function assertDiskForMemory(engine: EngineEntry, memoryBytes: number, diskBytes: number): void {
  const least = leastDiskBytes(engine, memoryBytes);
  if (diskBytes < least)
    throw invalidSize(
      `${engine.name} writes its data more than once: with this memory, diskBytes is at least ${String(least)}.`,
    );
}

const SIZES = ['cpuMillis', 'memoryBytes', 'diskBytes'] as const;

export function sizeOf({ cpuMillis, memoryBytes, diskBytes }: DatabaseSize): DatabaseSize {
  return { cpuMillis, memoryBytes, diskBytes };
}
export function sameSize(one: DatabaseSize, other: DatabaseSize): boolean {
  return SIZES.every((name) => one[name] === other[name]);
}
/** The limits of its container, which only another container has: the size of the disk is none. */
export function sameLimits(one: DatabaseSize, other: DatabaseSize): boolean {
  return one.cpuMillis === other.cpuMillis && one.memoryBytes === other.memoryBytes;
}
/** The larger of two, amount by amount: what holds both. */
export function largerSize(one: DatabaseSize, other: DatabaseSize): DatabaseSize {
  return {
    cpuMillis: Math.max(one.cpuMillis, other.cpuMillis),
    memoryBytes: Math.max(one.memoryBytes, other.memoryBytes),
    diskBytes: Math.max(one.diskBytes, other.diskBytes),
  };
}

/**
 * The size a person gives an existing database (#814); anything left out stays. `usedBytes` is what
 * its data took when its server last measured it: no disk is declared smaller, since the server would
 * take nothing new from then on. What is not touched is not judged by the limits of this release.
 */
export function resizedTo(
  database: Pick<Database, 'engine'> & DatabaseSize,
  usedBytes: number | null,
  change: Partial<DatabaseSize>,
): DatabaseSize {
  const engine = ENGINES.find(({ id }) => id === database.engine);
  if (!engine) throw new Error('a stored database has an engine this release does not know');
  if (SIZES.every((name) => change[name] === undefined))
    throw invalidSize('Give at least one of cpuMillis, memoryBytes and diskBytes.');
  const amount = (name: keyof DatabaseSize) => {
    const value = change[name] ?? database[name];
    return value === database[name] ? value : amountFor(engine, name, value);
  };
  const size = {
    cpuMillis: amount('cpuMillis'),
    memoryBytes: amount('memoryBytes'),
    diskBytes: amount('diskBytes'),
  };
  if (size.memoryBytes !== database.memoryBytes || size.diskBytes !== database.diskBytes)
    assertDiskForMemory(engine, size.memoryBytes, size.diskBytes);
  if (size.diskBytes === database.diskBytes) return size;
  if (usedBytes !== null && size.diskBytes < usedBytes)
    throw new ConflictError(
      'database_larger_than_disk',
      `The data of this database takes ${String(usedBytes)} bytes: diskBytes is at least that.`,
      { usedBytes },
    );
  if (usedBytes === null && size.diskBytes < database.diskBytes)
    throw new ConflictError(
      'database_not_measured',
      'Its server has not measured the data of this database yet, so its disk is not reduced. Try again in about ten minutes.',
    );
  return size;
}

/** The database a request describes, its image taken from the catalogue. */
export function newDatabase(request: DatabaseRequest): NewDatabase {
  const invalid = (code: string, message: string) => new InvalidInputError(code, message);
  if (!DATABASE_NAME.test(request.name))
    throw invalid(
      'invalid_database_name',
      'A database name has 3 to 40 lowercase letters, digits and hyphens, starts with a letter and does not end with a hyphen.',
    );
  // Others answer to these on the network, so the agent refuses them: it would never start.
  if (request.name === 'localhost' || request.name.startsWith('sk-'))
    throw invalid(
      'invalid_database_name',
      'A database is not named localhost, and its name does not start with sk-: other things of its network have those names.',
    );
  const engine = ENGINES.find(({ id }) => id === request.engine);
  if (!engine) throw invalid('invalid_database_engine', 'This engine is not offered.');
  const version =
    request.major === undefined
      ? engine.versions[0]
      : engine.versions.find(({ major }) => major === request.major);
  if (!version)
    throw invalid(
      'invalid_database_version',
      `${engine.name} is offered in versions ${engine.versions.map(({ major }) => major).join(', ')}.`,
    );
  const amount = (name: keyof DatabaseSize) =>
    amountFor(engine, name, request[name] ?? DATABASE_LIMITS[name].default);
  const memoryBytes = amount('memoryBytes');
  // One that keeps its data in memory writes it down more than once: what nobody chose follows.
  const diskBytes =
    request.diskBytes === undefined
      ? Math.max(amount('diskBytes'), leastDiskBytes(engine, memoryBytes))
      : amount('diskBytes');
  assertDiskForMemory(engine, memoryBytes, diskBytes);
  return {
    name: request.name,
    engine: engine.id,
    major: version.major,
    image: version.image,
    cpuMillis: amount('cpuMillis'),
    memoryBytes,
    diskBytes,
  };
}

/** The login the engine holds for applications (ADR 0038, section 4). */
export const ENGINE_LOGIN = 'app';

/**
 * The name of the login that replaces these. Where a rotation adds a login, never one of them, whose
 * sessions would go on. Where it adds a password, the same: what an application made there belongs to
 * the name.
 */
export function nextLogin(engine: string, used: readonly string[]): string {
  if (engineRuntime(engine).rotates === 'password') return ENGINE_LOGIN;
  let name = ENGINE_LOGIN;
  for (let next = 2; used.includes(name); next++) name = `${ENGINE_LOGIN}_${String(next)}`;
  return name;
}
/**
 * What its container may write outside its volume (ADR 0022): next to nothing, since the engine
 * keeps its data and its temporary files on the volume.
 */
export const LAYER_BYTES = GiB;

/** What an application connects with: never shown, logged or stored, only injected. */
export function connectionString(
  database: Pick<Database, 'name' | 'engine'>,
  zone: string,
  login: { readonly name: string; readonly password: Secret },
): Secret {
  const runtime = engineRuntime(database.engine);
  return new Secret(
    `${runtime.scheme}://${login.name}:${login.password.expose()}@${database.name}.${zone}:${String(runtime.port)}/${runtime.database}${runtime.options ?? ''}`,
  );
}

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 62^43 is just above 2^256: 32 random bytes always fit, and are always written this long. */
const PASSWORD_LENGTH = 43;

/** 32 random bytes written in letters and digits, which need no escaping anywhere. */
export function newPassword(random: Uint8Array): Secret {
  let value = random.reduce((sum, byte) => sum * 256n + BigInt(byte), 0n);
  let text = '';
  for (let index = 0; index < PASSWORD_LENGTH; index++) {
    text = (ALPHABET[Number(value % 62n)] ?? '') + text;
    value /= 62n;
  }
  return new Secret(text);
}

/** Its volume's name among its own: those a restore set aside have others (ADR 0038, section 7). */
export const VOLUME_NAME = 'data';

/**
 * Its container's name, which no replica's looks like. A restore in place makes another container,
 * beside the one that serves: `restore` is the end of its id.
 */
export function databaseContainer(
  database: Pick<Database, 'id' | 'name'>,
  restore?: string,
): string {
  const name = `sk-${database.name.slice(0, 24)}-${database.id.slice(-12)}-db`;
  return restore === undefined ? name : `${name}-${restore}`;
}

/** The last release whose agent knows neither a database's container nor `ConfigureDatabase`. */
const LAST_AGENT_WITHOUT_DATABASES = parseReleaseVersion('0.1.0-beta.3');

/**
 * Whether an agent of this version runs managed databases. `dev` is one built from source, as
 * development and the tests run it; no server installed from a release reports it.
 */
export function runsDatabases(agentVersion: unknown): boolean {
  const version = parseReleaseVersion(agentVersion);
  return (
    agentVersion === 'dev' ||
    (version !== null &&
      LAST_AGENT_WITHOUT_DATABASES !== null &&
      compareVersions(version, LAST_AGENT_WITHOUT_DATABASES) > 0)
  );
}

/** Why one server cannot run a database. */
export interface ServerRefusal {
  readonly name: string;
  readonly reason: PlacementRejection | 'processor' | 'kernel' | 'agent_too_old';
}
export function outdatedAgents(servers: readonly string[]): ServerRefusal[] {
  return servers.map((name) => ({ name, reason: 'agent_too_old' }));
}

/** Nothing new is asked of an older agent: it is named, for a person to upgrade it. */
export function agentsWithoutDatabases(servers: readonly string[]): ConflictError {
  return new ConflictError(
    'agent_upgrade_required',
    `The agent of ${servers.join(', ')} is too old to run databases. Upgrade it on the Servers page, then try again.`,
    { servers: outdatedAgents(servers) },
  );
}
