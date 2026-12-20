import { ENGINES, type EngineId } from './engine-catalogue';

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
  readonly scheme: 'postgresql' | 'mysql';
  /**
   * Where the official image keeps its data, which its volume is mounted at. Anywhere else, the data
   * would be in an anonymous volume and go with the container.
   */
  readonly dataPath: (major: string) => string;
  /**
   * What the image reads once, when the volume is empty. No password is in it: the administrator has
   * none that anyone knows, and answers inside the container alone.
   */
  readonly env: (database: string) => readonly { readonly name: string; readonly value: string }[];
  /** The engine's own command, with the settings of its size; none for the image's own. */
  readonly command: (memoryBytes: number) => readonly string[];
  /** The size of /dev/shm, where Docker gives 64 MiB; undefined for Docker's. */
  readonly sharedMemoryBytes: (memoryBytes: number) => number | undefined;
  /** What a rotation adds beside what is in use: another login, or another password of the same. */
  readonly rotates: 'login' | 'password';
  /** Whether a restore is all or nothing, in one transaction, and leaves nothing when it fails. */
  readonly restoresWhole: boolean;
  /** Whether a restore needs the application's login, with its password. */
  readonly restoresWithLogin: boolean;
}

const POSTGRESQL: EngineRuntime = {
  port: 5432,
  scheme: 'postgresql',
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

const RUNTIMES: Readonly<Record<EngineId, EngineRuntime>> = {
  postgresql: POSTGRESQL,
  mysql: MYSQL,
  mariadb: MARIADB,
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
