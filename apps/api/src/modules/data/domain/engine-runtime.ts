import { ENGINES, type EngineId } from './engine-catalogue';

/** The database the engine holds for applications, where databases have names (ADR 0038, section 4). */
export const ENGINE_DATABASE = 'app';

const MiB = 2 ** 20;
const GiB = 2 ** 30;

/**
 * How an engine of the catalogue runs (ADR 0038, sections 2 to 7): what its official image reads, and
 * where the engines differ for the control plane. The agent knows the rest, such as their SQL.
 */
export interface EngineRuntime {
  /** The engine's usual port. */
  readonly port: number;
  /** How the address an application gets starts. */
  readonly scheme: 'postgresql' | 'mysql' | 'redis' | 'mongodb';
  /** The database in that address: its name, or its number where they have none. */
  readonly database: string;
  /** What that address ends with, for an engine whose drivers must be told more. */
  readonly options?: string;
  /**
   * Where the official image keeps its data, which its volume is mounted at. Anywhere else, the data
   * would be in an anonymous volume and go with the container.
   */
  readonly dataPath: (major: string) => string;
  /**
   * Another volume that the image declares and that nothing uses: in memory, since Docker would make
   * an anonymous one again with each container.
   */
  readonly emptyPath?: string;
  /**
   * What the image reads once, when the volume is empty. No password is in it: the administrator has
   * none that anyone knows and answers inside the container alone, or gets it over `ConfigureDatabase`
   * (`administered`).
   */
  readonly env: (database: string) => readonly { readonly name: string; readonly value: string }[];
  /**
   * The engine's own command, with the settings of its size; none for the image's own. The disk is the
   * one the database was created with, for a setting that the engine reads with an empty volume alone.
   */
  readonly command: (memoryBytes: number, createdDiskBytes: number) => readonly string[];
  /** The size of /dev/shm, where Docker gives 64 MiB; undefined for Docker's. */
  readonly sharedMemoryBytes: (memoryBytes: number) => number | undefined;
  /** What a rotation adds beside what is in use: another login, or another password of the same. */
  readonly rotates: 'login' | 'password';
  /** Whether a restore is all or nothing, in one transaction, and leaves nothing when it fails. */
  readonly restoresWhole: boolean;
  /** Whether a restore needs the application's login, with its password. */
  readonly restoresWithLogin: boolean;
  /**
   * Whether its administrator has a password, since the engine cannot keep that login to the inside of
   * its container: each action on the database carries it (ADR 0038, section 4).
   */
  readonly administered: boolean;
  /**
   * Whether a restore writes the backup on the volume before the engine reads it, which takes its
   * room twice (SPEC 3.3).
   */
  readonly restoresFromFile: boolean;
  /**
   * Whether its logins stay as they are while a backup reads it: the dump would hold the change, and
   * no restore could write that back. A rotation then waits for the end of the backup.
   */
  readonly configuresAlone?: boolean;
  /** Whether a backup comes back in the major that made it alone, as the engine's makers say. */
  readonly restoresSameMajor?: boolean;
}

const POSTGRESQL: EngineRuntime = {
  port: 5432,
  scheme: 'postgresql',
  database: ENGINE_DATABASE,
  // PostgreSQL 18 moved it.
  dataPath: (major) => (Number(major) >= 18 ? '/var/lib/postgresql' : '/var/lib/postgresql/data'),
  env: (database) => [
    // The kernel answers another value each time.
    { name: 'POSTGRES_PASSWORD_FILE', value: '/proc/sys/kernel/random/uuid' },
    { name: 'POSTGRES_DB', value: database },
  ],
  command: () => [],
  // Parallel queries share memory through it: a quarter of the memory, which Docker counts in.
  sharedMemoryBytes: (memoryBytes) =>
    Math.min(Math.max(Math.floor(memoryBytes / 4), 64 * MiB), GiB),
  rotates: 'login',
  restoresWhole: true,
  restoresWithLogin: false,
  administered: false,
  restoresFromFile: false,
};

/**
 * What InnoDB keeps of the data in memory: two fifths of what the container may take, in steps of
 * 64 MiB. The connections, the sorts and the engine itself share the rest.
 */
export function bufferPoolBytes(memoryBytes: number): number {
  return Math.max(Math.floor((memoryBytes * 0.4) / (64 * MiB)), 1) * 64 * MiB;
}

/** Below this, MySQL's performance schema would take too much of the memory: 235 MiB of it. */
const PERFORMANCE_SCHEMA_FROM = 2 * GiB;

/** What MySQL and MariaDB have in common. */
const mysqlOptions = (memoryBytes: number): string[] => [
  // There is no replica to feed and no point-in-time recovery: the log would only fill the disk.
  // With it, an application would also need a privilege of the server to create a trigger.
  '--skip-log-bin',
  // No client reads a file of its own machine because a server asks for it.
  '--local-infile=0',
  // A client is known by its address: no connection waits for the name of another container.
  '--skip-name-resolve',
  // A row as large as these engines take can be written, dumped and restored.
  '--max-allowed-packet=1G',
  `--innodb-buffer-pool-size=${String(bufferPoolBytes(memoryBytes))}`,
];

const MYSQL: EngineRuntime = {
  port: 3306,
  scheme: 'mysql',
  database: ENGINE_DATABASE,
  dataPath: () => '/var/lib/mysql',
  env: (database) => [
    { name: 'MYSQL_ALLOW_EMPTY_PASSWORD', value: 'yes' },
    { name: 'MYSQL_ROOT_HOST', value: 'localhost' },
    { name: 'MYSQL_DATABASE', value: database },
  ],
  command: (memoryBytes) => [
    'mysqld',
    ...mysqlOptions(memoryBytes),
    // A second protocol, on a port of its own, that nothing here uses.
    '--mysqlx=OFF',
    ...(memoryBytes < PERFORMANCE_SCHEMA_FROM ? ['--performance-schema=OFF'] : []),
  ],
  sharedMemoryBytes: () => undefined,
  rotates: 'password',
  restoresWhole: false,
  restoresWithLogin: true,
  administered: false,
  restoresFromFile: false,
};

const MARIADB: EngineRuntime = {
  ...MYSQL,
  env: (database) => [
    { name: 'MARIADB_ALLOW_EMPTY_ROOT_PASSWORD', value: '1' },
    { name: 'MARIADB_ROOT_HOST', value: 'localhost' },
    { name: 'MARIADB_DATABASE', value: database },
  ],
  // Off in MariaDB unless asked: an application could create an event, which would never run.
  command: (memoryBytes) => ['mariadbd', ...mysqlOptions(memoryBytes), '--event-scheduler=ON'],
};

/** What its data may fill of its memory; undefined for an engine whose disk is the limit. */
export function dataMemoryBytes(engine: string, memoryBytes: number): number | undefined {
  const percent = ENGINES.find(({ id }) => id === engine)?.dataMemoryPercent;
  return percent ? Math.floor((memoryBytes * percent) / 100) : undefined;
}

/**
 * The least disk for an engine that keeps its data in memory and writes it down, in percent of its
 * memory: four times what the data may fill (SPEC 5.4). Its append-only file holds the data, then up to
 * as much again before it is written anew, beside it, while the next one starts. Undefined for an engine
 * whose data may take any size.
 */
export function leastDiskPercent(engine: string): number | undefined {
  const percent = ENGINES.find(({ id }) => id === engine)?.dataMemoryPercent;
  return percent ? 4 * percent : undefined;
}

const REDIS: EngineRuntime = {
  port: 6379,
  scheme: 'redis',
  database: '0',
  dataPath: () => '/data',
  env: () => [],
  command: (memoryBytes) => [
    'redis-server',
    // Its logins, which the agent writes: a pattern, since Redis then starts without the file. Until it
    // is there, only a client inside the container gets in.
    '--include',
    '/data/shipkeep.con[f]',
    '--protected-mode',
    'yes',
    // Its data is in the append-only file, which loses a second at most, and nowhere else: a dump of
    // its own would be a second copy that no one reads.
    '--save',
    '',
    '--appendonly',
    'yes',
    // A database never drops data: once it is full, writes are refused and reads go on.
    '--maxmemory',
    String(dataMemoryBytes('redis', memoryBytes)),
    '--maxmemory-policy',
    'noeviction',
    // A restore loads a file (SPEC 3.3). From inside the container alone, and for the administrator.
    '--enable-debug-command',
    'local',
    // Out of memory, the kernel kills the copy that a dump or a rewrite reads, and not the server.
    '--oom-score-adj',
    'yes',
    '--repl-diskless-sync-delay',
    '0',
  ],
  sharedMemoryBytes: () => undefined,
  rotates: 'password',
  restoresWhole: false,
  restoresWithLogin: false,
  administered: true,
  restoresFromFile: true,
};

/**
 * The size of MongoDB's oplog, in the megabytes its option counts: a tenth of the disk, between the
 * least that it takes and the most that it gives itself. A dump may last as long as the oplog holds
 * what is written meanwhile (SPEC 5.4).
 */
export function oplogMegabytes(diskBytes: number): number {
  return Math.min(Math.max(Math.floor(diskBytes / 10 / MiB), 990), 50_000);
}

const MONGODB: EngineRuntime = {
  port: 27017,
  scheme: 'mongodb',
  database: ENGINE_DATABASE,
  // It is a set of one member, which has an address inside its container alone: a driver that looks
  // for the members of the set would go there.
  options: '?directConnection=true',
  dataPath: () => '/data/db',
  emptyPath: '/data/configdb',
  env: () => [],
  command: (_memoryBytes, createdDiskBytes) => [
    'mongod',
    // Only a replica set has the oplog that makes a dump of one instant.
    '--replSet',
    'shipkeep',
    // The agent writes it before the first start.
    '--keyFile',
    '/data/db/shipkeep.key',
    '--bind_ip_all',
    // MongoDB makes it with its first start, and no later value changes it.
    '--oplogSize',
    String(oplogMegabytes(createdDiskBytes)),
    // Without a line for each connection.
    '--quiet',
  ],
  sharedMemoryBytes: () => undefined,
  rotates: 'login',
  restoresWhole: false,
  restoresWithLogin: false,
  administered: false,
  restoresFromFile: false,
  configuresAlone: true,
  restoresSameMajor: true,
};

const RUNTIMES: Readonly<Record<EngineId, EngineRuntime>> = {
  postgresql: POSTGRESQL,
  mysql: MYSQL,
  mariadb: MARIADB,
  redis: REDIS,
  mongodb: MONGODB,
};

/** A stored engine as one of the catalogue: the database refuses any other. */
export function engineId(engine: string): EngineId {
  const known = ENGINES.find(({ id }) => id === engine);
  if (!known) throw new Error('a stored database has an engine this release does not know');
  return known.id;
}

export function engineRuntime(engine: string): EngineRuntime {
  return RUNTIMES[engineId(engine)];
}
