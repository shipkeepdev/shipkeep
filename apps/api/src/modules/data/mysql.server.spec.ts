import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { getContainerRuntimeClient } from 'testcontainers';

import { type BackedUpServer, backedUpServer } from '../../testing/backed-up-server';
import { DATABASE_OWNER } from '../../testing/real-server';

import { DATABASE_LOGINS, type DatabaseLoginStore } from './application/ports';

interface Shown {
  readonly id: string;
  readonly state: string;
  readonly failure: string | null;
  readonly address: string;
  readonly image: string;
  readonly major: string;
}

/**
 * MySQL and MariaDB for real (ADR 0038, M5.1h), with the least memory each is offered with: the control
 * plane and its workers, the agent, the official images in Docker and an S3 storage over HTTPS. What an
 * application does here goes over the network, with the login it would be given.
 */
describe('MySQL and MariaDB on a real server', () => {
  let world: BackedUpServer;
  let admin: Client;

  beforeAll(async () => {
    world = await backedUpServer();
    admin = new Client({ connectionString: world.fixture.databaseUrl });
    await admin.connect();
  }, 400_000);
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (world as BackedUpServer | undefined)?.close();
  }, 120_000);

  describe.each([
    {
      engine: 'mysql',
      name: 'shop-mysql',
      major: '8.4',
      memoryBytes: 2 ** 29,
      older:
        'mysql:8.4.11-oraclelinux9@sha256:0f51e63e537a1f176423fa03ef559aabe6fa4372a53160a44bc7e75da7d15364',
      later: '9.7',
    },
    {
      engine: 'mariadb',
      name: 'shop-mariadb',
      major: '11.8',
      memoryBytes: 2 ** 28,
      older:
        'mariadb:11.8.9-noble@sha256:e1d5495f445654134f226f55a41ce0da227116f6f27f283101f405c794d841fc',
      later: '12.3',
    },
  ])('$engine', ({ engine, name, major, memoryBytes, older, later }) => {
    let database: Shown;
    let backupId: string;
    let sums: string;

    const at = () => world.fixture.environment;
    const path = ({ id }: Pick<Shown, 'id'>) => `${at()}/databases/${id}`;
    const read = async (one: Pick<Shown, 'id'>) =>
      (await world.fixture.get(path(one)).expect(200)).body as Shown;
    async function created(route: string, body: object): Promise<Shown> {
      const one = (await world.fixture.post(route, 'owner', body).expect(201)).body as Shown;
      world.server.adopt(one.id, DATABASE_OWNER);
      return one;
    }
    async function becomes(one: Pick<Shown, 'id'>, state: string): Promise<Shown> {
      let now: Shown | undefined;
      await world.until(`${name} is ${state}`, async () => {
        now = await read(one);
        if (now.state === 'failed' && state !== 'failed')
          throw new Error(`${String(now.failure)}; the agent said:\n${world.server.log()}`);
        return now.state === state;
      });
      return now as Shown;
    }
    const container = (one: Pick<Shown, 'id'>) =>
      world.fixture.database.runTenant(world.fixture.organizationId, async () => {
        const { container: placed } =
          await world.fixture.database.client.allocation.findFirstOrThrow({
            where: { databaseId: one.id, state: 'placed' },
            select: { container: true },
          });
        return placed;
      });
    /** The login applications are given now. */
    const login = (one: Pick<Shown, 'id'>) =>
      world.fixture.database.runTenant(world.fixture.organizationId, async () => {
        const logins = await world.fixture.app.get<DatabaseLoginStore>(DATABASE_LOGINS).list({
          organizationId: world.fixture.organizationId,
          environmentId: world.fixture.environmentId,
          databaseId: one.id,
        });
        expect(logins).toHaveLength(1);
        return logins[0];
      });
    /** SQL as the application's login, at the database's address. */
    async function sql(
      one: Shown,
      statements: readonly string[],
      password?: string,
    ): Promise<{ code: number; out: string }> {
      const client = (await getContainerRuntimeClient()).container;
      const secret = password ?? (await login(one)).password.expose();
      const { output, exitCode } = await client.exec(
        client.getById(await container(one)),
        [
          engine,
          '--no-defaults',
          `--host=${one.address}`,
          '--user=app',
          '-BN',
          '--database=app',
          ...(engine === 'mariadb' ? ['--skip-ssl'] : []),
          `--execute=${statements.join(';\n')}`,
        ],
        { env: { MYSQL_PWD: secret } },
      );
      return { code: exitCode, out: output.trim() };
    }
    async function works(one: Shown, ...statements: string[]): Promise<string> {
      const { code, out } = await sql(one, statements);
      if (code !== 0) throw new Error(`${name}: ${out}`);
      return out;
    }
    const version = async (one: Shown) => (await works(one, 'SELECT VERSION()')).split('-')[0];
    /** What an engine with a binary log refuses to whoever is not its administrator. */
    const codes = (one: Shown, suffix: string) =>
      works(
        one,
        `CREATE FUNCTION f_${suffix}() RETURNS int RETURN 7`,
        `CREATE TRIGGER t_${suffix} BEFORE INSERT ON notes FOR EACH ROW SET NEW.seen = CONCAT(NEW.seen, '${suffix};')`,
        `SELECT f_${suffix}()`,
      );
    const SUMS = ['CHECKSUM TABLE blobs', 'SELECT COUNT(*) FROM blobs'];

    it('is created with the least memory, and answers to its login', async () => {
      database = await created(`${at()}/databases`, {
        name,
        engine,
        major,
        // Two engines with a copy each, and a restore beside one: CI's machines have four.
        cpuMillis: 500,
        memoryBytes,
        diskBytes: 2 ** 30,
      });
      await becomes(database, 'running');
      await works(
        database,
        "CREATE TABLE notes (id int PRIMARY KEY AUTO_INCREMENT, note varchar(50), seen varchar(200) NOT NULL DEFAULT '')",
        'CREATE TABLE blobs (id int PRIMARY KEY AUTO_INCREMENT, body varbinary(1024))',
        'CREATE VIEW counted AS SELECT COUNT(*) AS n FROM notes',
      );
      expect(await codes(database, 'made')).toBe('7');
      await works(database, "INSERT INTO notes(note) VALUES ('kept')");
      for (let half = 0; half < 2; half++)
        await works(
          database,
          `INSERT INTO blobs(body) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
             SELECT RANDOM_BYTES(1024) FROM n CROSS JOIN (SELECT 1 FROM n LIMIT 9) m`,
        );
      expect(await works(database, 'SELECT note, seen FROM notes', 'SELECT n FROM counted')).toBe(
        'kept\tmade;\n1',
      );
      // Its events run, where the engine leaves them off too.
      expect(await works(database, 'SELECT @@event_scheduler, @@log_bin')).toBe('ON\t0');
      const refused = await sql(database, ['SELECT 1'], randomBytes(32).toString('hex'));
      expect(refused).toMatchObject({ out: expect.stringMatching(/Access denied/) as string });
    }, 400_000);

    it('is updated to the newer image of its version, with all it may do', async () => {
      const { image } = await read(database);
      await admin.query('UPDATE databases SET image = $2 WHERE id = $1', [database.id, older]);
      await world.fixture.post(`${path(database)}/restart`, 'owner', {}).expect(200);
      await becomes(database, 'running');
      expect(await version(database)).toBe(/:([0-9.]+)-/.exec(older)?.[1]);
      await world.fixture.post(`${path(database)}/update`, 'owner', {}).expect(200);
      await becomes(database, 'running');
      expect(await version(database)).toBe(/:([0-9.]+)-/.exec(image)?.[1]);
      expect(await codes(database, 'updated')).toBe('7');
      await works(database, "INSERT INTO notes(note) VALUES ('after')");
      expect(await works(database, 'SELECT note, seen FROM notes ORDER BY id')).toBe(
        'kept\tmade;\nafter\tmade;updated;',
      );
    }, 400_000);

    it('changes its password for another, which the old one does not outlive', async () => {
      const { password: old } = await login(database);
      await world.fixture.post(`${path(database)}/rotate-password`, 'owner', {}).expect(200);
      await becomes(database, 'running');
      expect((await login(database)).name).toBe('app');
      expect(await works(database, 'SELECT COUNT(*) FROM notes')).toBe('2');
      expect((await sql(database, ['SELECT 1'], old.expose())).out).toMatch(/Access denied/);
    }, 200_000);

    it('is backed up, and restored into a later version', async () => {
      sums = await works(database, ...SUMS);
      expect(sums).toMatch(/\n18000$/);
      const asked = await world.fixture.post(`${path(database)}/backups`, 'owner', {}).expect(201);
      ({ id: backupId } = asked.body as { id: string });
      await world.until('the backup succeeded', async () => {
        const { state, failure } = (
          await world.fixture.get(`${path(database)}/backups/${backupId}`).expect(200)
        ).body as { state: string; failure: { reason: string } | null };
        if (state === 'failed') throw new Error(String(failure?.reason));
        return state === 'succeeded';
      });
      const copy = await created(`${at()}/backups/${backupId}/restore`, {
        name: `${name}-copy`,
        major: later,
      });
      await becomes(copy, 'running');
      expect(await version(copy)).toMatch(new RegExp(`^${later.replace('.', '\\.')}\\.`));
      expect((await works(copy, ...SUMS)).split('\n')[1]).toBe('18000');
      expect(await works(copy, 'SELECT SUM(CRC32(body)) FROM blobs')).toBe(
        await works(database, 'SELECT SUM(CRC32(body)) FROM blobs'),
      );
      // What came back is the application's, and it may go on from there.
      expect(await codes(copy, 'restored')).toBe('7');
      await works(copy, "INSERT INTO notes(note) VALUES ('copy')");
      expect(await works(copy, 'SELECT seen FROM notes ORDER BY id DESC LIMIT 1')).toBe(
        'made;updated;restored;',
      );
      await world.fixture.post(`${path(copy)}/stop`, 'owner', {}).expect(200);
      await becomes(copy, 'stopped');
    }, 400_000);

    it('takes its backup back in place', async () => {
      await works(database, "INSERT INTO notes(note) VALUES ('since')", 'DELETE FROM blobs');
      const { token } = (
        await world.fixture
          .post(`${world.fixture.root}/confirmations`, 'owner', {
            action: 'database.restore',
            target: database.id,
            name,
          })
          .expect(201)
      ).body as { token: string };
      await world.fixture
        .post(`${path(database)}/backups/${backupId}/restore`, 'owner', { confirmation: token })
        .expect(202);
      await world.until('the backup is in its place', async () => {
        const { restore } = (await world.fixture.get(path(database)).expect(200)).body as {
          restore: { state: string; failure: string | null } | null;
        };
        if (restore?.state === 'failed') throw new Error(String(restore.failure));
        return restore?.state === 'succeeded';
      });
      await becomes(database, 'running');
      expect(await works(database, ...SUMS)).toBe(sums);
      expect(await works(database, 'SELECT COUNT(*) FROM notes')).toBe('2');
    }, 400_000);

    it('never went over its memory, and shows its password nowhere', async () => {
      const { password } = await login(database);
      const inspected = await world.server.docker.getContainer(await container(database)).inspect();
      expect(inspected).toMatchObject({ RestartCount: 0, State: { OOMKilled: false } });
      for (const text of [JSON.stringify(inspected), world.server.log()])
        expect(text).not.toContain(password.expose());
      expect(inspected.HostConfig.PortBindings ?? {}).toEqual({});
    });
  });
});
