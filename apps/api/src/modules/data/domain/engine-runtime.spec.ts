import { ENGINES } from './engine-catalogue';
import { bufferPoolBytes, engineId, engineRuntime } from './engine-runtime';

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
    expect(engineRuntime('postgresql').command(GiB)).toEqual([]);
    expect(engineRuntime('mysql').command(GiB)).toEqual([
      'mysqld',
      ...common,
      `--innodb-buffer-pool-size=${String(384 * MiB)}`,
      '--mysqlx=OFF',
      '--performance-schema=OFF',
    ]);
    expect(engineRuntime('mysql').command(2 * GiB)).not.toContain('--performance-schema=OFF');
    expect(engineRuntime('mariadb').command(GiB)).toEqual([
      'mariadbd',
      ...common,
      `--innodb-buffer-pool-size=${String(384 * MiB)}`,
      '--event-scheduler=ON',
    ]);
  });

  it('knows the engines of the catalogue and no other', () => {
    expect(ENGINES.map(({ id }) => engineId(id))).toEqual(['postgresql', 'mysql', 'mariadb']);
    expect(() => engineRuntime('mongodb')).toThrow();
  });
});
