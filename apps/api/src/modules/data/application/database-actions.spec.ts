import { create, toBinary, toJsonString } from '@bufbuild/protobuf';
import { Secret } from '@shipkeep/domain';
import {
  type ActionRequest,
  ActionRequestSchema,
  DatabaseEngine,
  RestartPolicy_Mode,
} from '@shipkeep/proto-ts';

import type { DatabaseStep } from '../domain/database-plan';

import {
  databaseAction,
  eraseScratchAction,
  type PlacedDatabase,
  restoreAction,
} from './database-actions';

const ID = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const PASSWORD = 'fakePasswordOfLettersAndDigits0123456789abc';
const STEPS: readonly Exclude<DatabaseStep, 'restore'>[] = [
  'network',
  'pull',
  'volume',
  'stop',
  'remove',
  'create',
  'start',
  'configure',
];
const placed: PlacedDatabase = {
  database: {
    id: ID,
    environmentId: ID,
    name: 'billing-db',
    engine: 'postgresql',
    major: '18',
    image: `postgres:18.7-trixie@sha256:${'c'.repeat(64)}`,
    cpuMillis: 1000,
    memoryBytes: 2 ** 30,
    diskBytes: 10 * 2 ** 30,
  },
  place: {
    container: 'sk-billing-db-0123456789ab-db',
    volume: 'sk-vol-0123456789ab-data',
    volumeMade: false,
  },
  zone: 'production.shop.internal',
};
const mysql: PlacedDatabase = {
  ...placed,
  database: {
    ...placed.database,
    engine: 'mysql',
    major: '8.4',
    image: `mysql:8.4.13-oraclelinux9@sha256:${'d'.repeat(64)}`,
  },
};
const mariadb: PlacedDatabase = {
  ...placed,
  database: {
    ...placed.database,
    engine: 'mariadb',
    major: '11.8',
    image: `mariadb:11.8.10-noble@sha256:${'e'.repeat(64)}`,
  },
};
const redis: PlacedDatabase = {
  ...placed,
  database: {
    ...placed.database,
    engine: 'redis',
    major: '8.2',
    image: `redis:8.2.13-bookworm@sha256:${'f'.repeat(64)}`,
  },
};
const mongodb: PlacedDatabase = {
  ...placed,
  database: {
    ...placed.database,
    engine: 'mongodb',
    major: '9.0',
    image: `mongo:9.0.9-resolute@sha256:${'9'.repeat(64)}`,
  },
};
const ADMINISTRATOR = 'fakePasswordOfTheAdministrator0123456789abc';
const routed = { subnet: '10.216.8.0/27', address: '10.216.8.2', named: true };
const logins = [{ name: 'app', password: new Secret(PASSWORD) }] as const;
const all = (database: PlacedDatabase) =>
  STEPS.map((step) =>
    databaseAction(
      step,
      database,
      logins,
      database === redis ? new Secret(ADMINISTRATOR) : undefined,
    ),
  );
const spec = (action: ActionRequest['action']) =>
  action.case === 'createContainer' ? action.value.spec : undefined;

describe('the agent actions of a database (ADR 0038)', () => {
  it('makes its volume once: later, one that is gone is never replaced by an empty one', () => {
    const volume = (volumeMade: boolean) =>
      databaseAction('volume', { ...placed, place: { ...placed.place, volumeMade } });
    expect(volume(false)).toMatchObject({ case: 'ensureVolume', value: { mustExist: false } });
    expect(volume(true)).toMatchObject({ case: 'ensureVolume', value: { mustExist: true } });
  });

  it('runs one container on its volume, named on the ordinary network', () => {
    const container = spec(databaseAction('create', placed));
    expect(container).toMatchObject({
      name: 'sk-billing-db-0123456789ab-db',
      imageRef: `postgres@sha256:${'c'.repeat(64)}`,
      networkAliases: ['billing-db.production.shop.internal', 'billing-db'],
      ipv4Address: '',
      shmBytes: 2n ** 28n,
      // Never on the host: the contract cannot publish a port, and none is asked.
      ports: [{ containerPort: 5432, hostPort: 0 }],
      mounts: [
        {
          containerPath: '/var/lib/postgresql',
          source: { case: 'volumeName', value: 'sk-vol-0123456789ab-data' },
        },
      ],
      stopTimeout: { seconds: 120n },
    });
    const older = { ...placed, database: { ...placed.database, major: '17' } };
    expect(spec(databaseAction('create', older))?.mounts[0]?.containerPath).toBe(
      '/var/lib/postgresql/data',
    );
  });

  it('runs MySQL and MariaDB with their own command, port and volume', () => {
    expect(spec(databaseAction('create', mysql))).toMatchObject({
      imageRef: `mysql@sha256:${'d'.repeat(64)}`,
      databaseEngine: DatabaseEngine.MYSQL,
      command: expect.arrayContaining(['mysqld', '--skip-log-bin']) as string[],
      ports: [{ containerPort: 3306, hostPort: 0 }],
      mounts: [{ containerPath: '/var/lib/mysql' }],
      shmBytes: 0n,
    });
    expect(spec(databaseAction('create', mariadb))).toMatchObject({
      databaseEngine: DatabaseEngine.MARIADB,
      command: expect.arrayContaining(['mariadbd', '--skip-log-bin']) as string[],
    });
    expect(spec(databaseAction('create', placed))?.command).toEqual([]);
    // The newest first: the one these engines make the login's own.
    const two = [
      { name: 'app', password: new Secret(`${PASSWORD.slice(1)}2`) },
      { name: 'app', password: new Secret(PASSWORD) },
    ];
    expect(databaseAction('configure', mysql, two).value).toMatchObject({
      engine: DatabaseEngine.MYSQL,
      logins: [{ name: 'app', password: `${PASSWORD.slice(1)}2` }, { password: PASSWORD }],
    });
  });

  it('fills a database with what the archive must be, as its administrator in Redis alone', () => {
    const s3Target = {
      endpointHost: 's3.example.com',
      objectKey: 'shipkeep/archive.dump.age',
      identity: 'AGE-SECRET-KEY-PQ-1FAKE',
      firstLine: 'shipkeep-backup 1',
      partSizeBytes: 2n ** 24n,
    };
    const expected = { expectedSizeBytes: 5n, expectedSha256: 'b'.repeat(64) };
    const restore = ({ database, place }: PlacedDatabase) =>
      restoreAction(database, place, { s3Target, ...expected }, logins[0]);
    expect(restore(placed)).toMatchObject({
      case: 'restoreDatabase',
      value: {
        containerId: 'sk-billing-db-0123456789ab-db',
        database: 'app',
        ...expected,
        s3Target: { ...s3Target, recipient: '', presignedUrl: '' },
        // Nothing that would let the agent overwrite: it never does.
        confirmationToken: '',
      },
    });
    // The agent finds PostgreSQL's login by itself, and refuses one; the others ask for a password.
    expect(restore(placed).value).not.toHaveProperty('login');
    for (const database of [mysql, mariadb])
      expect(restore(database).value).toMatchObject({
        login: { name: 'app', password: PASSWORD },
        administratorPassword: '',
      });
    const filled = restoreAction(
      redis.database,
      redis.place,
      { s3Target, ...expected },
      logins[0],
      new Secret(ADMINISTRATOR),
    );
    expect(filled.value).toMatchObject({ administratorPassword: ADMINISTRATOR });
    expect(filled.value).not.toHaveProperty('login');
  });

  it('runs Redis with its data on the volume, and its logins beside them', () => {
    expect(spec(databaseAction('create', redis))).toMatchObject({
      imageRef: `redis@sha256:${'f'.repeat(64)}`,
      databaseEngine: DatabaseEngine.REDIS,
      env: [],
      command: expect.arrayContaining(['--include', '/data/shipkeep.con[f]']) as string[],
      ports: [{ containerPort: 6379, hostPort: 0 }],
      mounts: [{ containerPath: '/data' }],
    });
  });

  it('runs MongoDB with its data on the volume, and nothing in the other one its image declares', () => {
    for (const database of [mongodb, { ...mongodb, zone: '', scratch: true }])
      expect(spec(databaseAction('create', database))).toMatchObject({
        imageRef: `mongo@sha256:${'9'.repeat(64)}`,
        databaseEngine: DatabaseEngine.MONGODB,
        env: [],
        command: expect.arrayContaining(['--oplogSize', '1024']) as string[],
        mounts: [
          { containerPath: '/data/db', source: { case: 'volumeName' } },
          { containerPath: '/data/configdb', source: { case: 'tmpfs', value: { mode: 0o700 } } },
        ],
      });
    for (const database of [placed, mysql, redis])
      expect(spec(databaseAction('create', database))?.mounts).toHaveLength(1);
  });

  it('gives each engine the settings of its size, which follow another one (#814)', () => {
    const at = (one: PlacedDatabase, size: Partial<PlacedDatabase['database']>) =>
      spec(databaseAction('create', { ...one, database: { ...one.database, ...size } }));
    const after = (container: ReturnType<typeof at>, option: string) =>
      container?.command[container.command.indexOf(option) + 1];
    const larger = { cpuMillis: 2500, memoryBytes: 4 * 2 ** 30 };
    expect(at(placed, larger)).toMatchObject({
      resources: { cpuMillis: 2500, memoryBytes: 4n * 2n ** 30n },
      shmBytes: 2n ** 30n,
    });
    for (const one of [mysql, mariadb]) {
      expect(at(one, {})?.command).toContain(`--innodb-buffer-pool-size=${String(6 * 2 ** 26)}`);
      expect(at(one, larger)?.command).toContain(
        `--innodb-buffer-pool-size=${String(25 * 2 ** 26)}`,
      );
    }
    expect(at(mysql, {})?.command).toContain('--performance-schema=OFF');
    expect(at(mysql, larger)?.command).not.toContain('--performance-schema=OFF');
    expect(after(at(redis, larger), '--maxmemory')).toBe(String(Math.floor(0.33 * 4 * 2 ** 30)));
    // MongoDB makes its oplog once, with its first start: the disk it was created with decides.
    const disk = { diskBytes: 100 * 2 ** 30 };
    expect(after(at(mongodb, disk), '--oplogSize')).toBe('10240');
    expect(after(at(mongodb, { ...disk, createdDiskBytes: 10 * 2 ** 30 }), '--oplogSize')).toBe(
      '1024',
    );
    expect(after(at(mongodb, { ...disk, createdDiskBytes: null }), '--oplogSize')).toBe('10240');
  });

  it('leaves its names to the private network set on a routed network', () => {
    const on = { ...placed, routed };
    expect(databaseAction('network', on).value).toMatchObject({ subnet: routed.subnet });
    const container = spec(databaseAction('create', on));
    expect(container).toMatchObject({
      ipv4Address: routed.address,
      dnsSearch: placed.zone,
      networkAliases: [],
    });
    expect(container?.network).not.toBe(spec(databaseAction('create', placed))?.network);
  });

  it('gives a restore test a container that nothing reaches, on a volume to throw away', () => {
    const scratch = { ...placed, scratch: true, zone: '' };
    expect(databaseAction('volume', scratch)).toMatchObject({
      value: { scratch: true, mustExist: false, labels: {} },
    });
    expect(databaseAction('volume', placed)).toMatchObject({ value: { scratch: false } });
    const container = spec(databaseAction('create', scratch));
    expect(container).toMatchObject({
      scratch: true,
      network: '',
      networkAliases: [],
      ipv4Address: '',
      dnsSearch: '',
      ports: [],
      labels: {},
      restartPolicy: { mode: RestartPolicy_Mode.NEVER },
    });
    expect(spec(databaseAction('create', placed))).toMatchObject({
      scratch: false,
      restartPolicy: { mode: RestartPolicy_Mode.ALWAYS },
    });
    expect(eraseScratchAction(placed.place)).toMatchObject({
      case: 'removeVolume',
      value: { name: placed.place.volume, confirmationToken: '' },
    });
  });

  it('carries the password in ConfigureDatabase alone', () => {
    for (const action of [placed, mysql, mariadb, redis, mongodb].flatMap(all)) {
      const text = toJsonString(ActionRequestSchema, create(ActionRequestSchema, { action }));
      const configures = action.case === 'configureDatabase';
      expect(text.includes(PASSWORD), action.case).toBe(configures);
      const administered = configures && action.value.engine === DatabaseEngine.REDIS;
      expect(text.includes(ADMINISTRATOR), action.case).toBe(administered);
    }
  });

  it('is what the agent accepts: the vectors its Go tests plan', async () => {
    const scratch = { ...placed, zone: '', scratch: true };
    const test = (['volume', 'create'] as const).map((step) => databaseAction(step, scratch));
    const mongoTest = databaseAction('create', { ...mongodb, zone: '', scratch: true });
    const lines = [placed, { ...placed, routed }, mysql, mariadb, redis, mongodb]
      .flatMap(all)
      .concat(eraseScratchAction(placed.place), test, mongoTest)
      .map((action) => {
        const bytes = toBinary(ActionRequestSchema, create(ActionRequestSchema, { action }));
        return `${String(action.case)} ${Buffer.from(bytes).toString('base64')}\n`;
      })
      .join('');
    await expect(lines).toMatchFileSnapshot(
      '../../../../../../agent/internal/actions/testdata/database-actions.txt',
    );
  });
});
