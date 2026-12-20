import { ENGINES } from './engine-catalogue';
import {
  bufferPoolBytes,
  dataMemoryBytes,
  engineId,
  engineRuntime,
  leastDiskPercent,
  oplogMegabytes,
} from './engine-runtime';

const MiB = 2 ** 20;
const GiB = 2 ** 30;

describe('how each engine runs (ADR 0038)', () => {
  it('keeps its data where its image does, on the volume', () => {
    const { dataPath } = engineRuntime('postgresql');
    expect(['16', '17', '18', '19'].map(dataPath)).toEqual([
      '/var/lib/postgresql/data',
      '/var/lib/postgresql/data',
      '/var/lib/postgresql',
      '/var/lib/postgresql',
    ]);
    for (const engine of ['mysql', 'mariadb'])
      expect(engineRuntime(engine).dataPath('11.8')).toBe('/var/lib/mysql');
    expect(engineRuntime('redis').dataPath('8.2')).toBe('/data');
    expect(engineRuntime('mongodb').dataPath('9.0')).toBe('/data/db');
  });

  it('names no password to its image, and no administrator that answers from outside', () => {
    expect(Object.fromEntries(ENGINES.map(({ id }) => [id, engineRuntime(id).env('app')]))).toEqual(
      {
        postgresql: [
          { name: 'POSTGRES_PASSWORD_FILE', value: '/proc/sys/kernel/random/uuid' },
          { name: 'POSTGRES_DB', value: 'app' },
        ],
        mysql: [
          { name: 'MYSQL_ALLOW_EMPTY_PASSWORD', value: 'yes' },
          { name: 'MYSQL_ROOT_HOST', value: 'localhost' },
          { name: 'MYSQL_DATABASE', value: 'app' },
        ],
        mariadb: [
          { name: 'MARIADB_ALLOW_EMPTY_ROOT_PASSWORD', value: '1' },
          { name: 'MARIADB_ROOT_HOST', value: 'localhost' },
          { name: 'MARIADB_DATABASE', value: 'app' },
        ],
        redis: [],
        mongodb: [],
      },
    );
  });

  it('gives PostgreSQL shared memory inside its limit, and leaves Docker its own elsewhere', () => {
    const shared = (engine: string) =>
      [GiB / 4, GiB, 100 * GiB].map(engineRuntime(engine).sharedMemoryBytes);
    expect(shared('postgresql')).toEqual([GiB / 16, GiB / 4, GiB]);
    expect(shared('mysql')).toEqual([undefined, undefined, undefined]);
  });

  it('sizes the cache of InnoDB to its container', () => {
    expect([256 * MiB, 512 * MiB, GiB, 2 * GiB, 16 * GiB].map(bufferPoolBytes)).toEqual([
      64 * MiB,
      192 * MiB,
      384 * MiB,
      768 * MiB,
      6528 * MiB,
    ]);
    // Never the whole of the least memory an engine is offered with.
    for (const { minMemoryBytes } of ENGINES)
      expect(bufferPoolBytes(minMemoryBytes)).toBeLessThan(minMemoryBytes / 2);
  });

  it('starts MySQL and MariaDB without a binary log, whatever created their container', () => {
    const common = [
      '--skip-log-bin',
      '--local-infile=0',
      '--skip-name-resolve',
      '--max-allowed-packet=1G',
    ];
    expect(engineRuntime('postgresql').command(GiB, GiB)).toEqual([]);
    expect(engineRuntime('mysql').command(GiB, GiB)).toEqual([
      'mysqld',
      ...common,
      `--innodb-buffer-pool-size=${String(384 * MiB)}`,
      '--mysqlx=OFF',
      '--performance-schema=OFF',
    ]);
    expect(engineRuntime('mysql').command(2 * GiB, GiB)).not.toContain('--performance-schema=OFF');
    expect(engineRuntime('mariadb').command(GiB, GiB)).toEqual([
      'mariadbd',
      ...common,
      `--innodb-buffer-pool-size=${String(384 * MiB)}`,
      '--event-scheduler=ON',
    ]);
  });

  it('starts Redis closed to the network, with a third of its memory for data that it never drops', () => {
    expect(engineRuntime('redis').command(GiB, GiB)).toEqual([
      'redis-server',
      ...['--include', '/data/shipkeep.con[f]'],
      ...['--protected-mode', 'yes'],
      ...['--save', ''],
      ...['--appendonly', 'yes'],
      ...['--maxmemory', '354334801'],
      ...['--maxmemory-policy', 'noeviction'],
      ...['--enable-debug-command', 'local'],
      ...['--oom-score-adj', 'yes'],
      ...['--repl-diskless-sync-delay', '0'],
    ]);
    expect(dataMemoryBytes('redis', 512 * MiB)).toBe(177_167_400);
    // It writes its data down again beside what it has, and what comes in meanwhile.
    expect(leastDiskPercent('redis')).toBe(132);
    for (const engine of ['postgresql', 'mysql', 'mariadb', 'mongodb'])
      expect([dataMemoryBytes(engine, GiB), leastDiskPercent(engine)], engine).toEqual([
        undefined,
        undefined,
      ]);
    // The agent asks the others for nothing, and refuses a password it did not ask for.
    expect(ENGINES.filter(({ id }) => engineRuntime(id).administered).map(({ id }) => id)).toEqual([
      'redis',
    ]);
  });

  it('starts MongoDB as a set of one member, with a tenth of its disk for its latest changes', () => {
    expect(engineRuntime('mongodb').command(GiB, 100 * GiB)).toEqual([
      'mongod',
      ...['--replSet', 'shipkeep'],
      ...['--keyFile', '/data/db/shipkeep.key'],
      '--bind_ip_all',
      ...['--oplogSize', '10240'],
      '--quiet',
    ]);
    // No less than MongoDB takes, no more than it gives itself.
    expect([5 * GiB, 10 * GiB, 1024 * GiB].map(oplogMegabytes)).toEqual([990, 1024, 50_000]);
    // Its logins stay as they are while a backup reads it, which no other engine asks.
    expect(
      ENGINES.filter(({ id }) => engineRuntime(id).configuresAlone).map(({ id }) => id),
    ).toEqual(['mongodb']);
  });

  it('knows the engines of the catalogue and no other', () => {
    expect(ENGINES.map(({ id }) => engineId(id))).toEqual([
      'postgresql',
      'mysql',
      'mariadb',
      'redis',
      'mongodb',
    ]);
    expect(() => engineRuntime('mongo')).toThrow();
  });
});
