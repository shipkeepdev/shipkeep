import type { ServerResponse } from 'node:http';

import { type BackedUpServer, backedUpServer } from '../../testing/backed-up-server';
import { DATABASE_OWNER } from '../../testing/real-server';
import { AgentActions } from '../fleet/application/agent-actions';

interface Shown {
  readonly id: string;
  readonly state: string;
  readonly failure: string | null;
  readonly restore: { readonly state: string; readonly failure: string | null } | null;
}

/** Of every table, whatever the order its rows come back in. */
const SUMS = `SELECT (SELECT count(*) || md5(string_agg(note, ',' ORDER BY n)) FROM notes)
  || (SELECT count(*) || md5(string_agg(encode(bytes, 'hex'), ',' ORDER BY n)) FROM blobs)
  || (SELECT count(*) FROM pg_indexes WHERE tablename = 'notes')`;

/**
 * A backup restored for real (ADR 0038, section 7), into a new database and in place: the control plane and its
 * workers, the agent, PostgreSQL in Docker and an S3 storage over HTTPS.
 */
describe('a restore on a real server', () => {
  let world: BackedUpServer;
  let source: Shown;
  let backupId: string;
  let sums: string;

  beforeAll(async () => {
    world = await backedUpServer();
    source = await created(`${world.fixture.environment}/databases`, {
      name: 'orders-db',
      engine: 'postgresql',
      major: '17',
      // Each copy of these tests reserves as much, beside the others: CI's machines have four.
      cpuMillis: 500,
      memoryBytes: 256 * 2 ** 20,
      diskBytes: 2 ** 30,
    });
    await becomes(source, 'running');
    // Three parts of an archive: pg_dump does not compress random bytes away.
    await world.psql(
      source.id,
      'CREATE EXTENSION pgcrypto',
      `CREATE TABLE notes AS SELECT n, gen_random_uuid()::text AS note FROM generate_series(1, 2000) n`,
      'CREATE UNIQUE INDEX notes_n ON notes(n)',
      `CREATE TABLE blobs AS SELECT n, gen_random_bytes(1024) AS bytes
         FROM generate_series(1, 36000) n`,
    );
    sums = await world.psql(source.id, SUMS);
    backupId = await backedUp(source);
  }, 400_000);
  afterAll(async () => {
    (world as BackedUpServer | undefined)?.front.intercept(undefined);
    await (world as BackedUpServer | undefined)?.close();
  }, 120_000);

  const path = ({ id }: Pick<Shown, 'id'>) => `${world.fixture.environment}/databases/${id}`;
  /** A backup of the database, once it succeeded. */
  async function backedUp(database: Shown): Promise<string> {
    const asked = await world.fixture.post(`${path(database)}/backups`, 'owner', {}).expect(201);
    const { id } = asked.body as { id: string };
    await world.until('the backup succeeded', async () => {
      const backup = (await world.fixture.get(`${path(database)}/backups/${id}`).expect(200))
        .body as { state: string; failure: { reason: string } | null };
      if (backup.state === 'failed') throw new Error(String(backup.failure?.reason));
      return backup.state === 'succeeded';
    });
    return id;
  }
  const read = async (database: Pick<Shown, 'id'>) =>
    (await world.fixture.get(path(database)).expect(200)).body as Shown;
  async function created(at: string, body: object): Promise<Shown> {
    const database = (await world.fixture.post(at, 'owner', body).expect(201)).body as Shown;
    world.server.adopt(database.id, DATABASE_OWNER);
    return database;
  }
  const restored = (body: object) =>
    created(`${world.fixture.environment}/backups/${backupId}/restore`, body);
  async function becomes(database: Shown, state: string): Promise<Shown> {
    let now = database;
    await world.until(`the database is ${state}`, async () => {
      now = await read(database);
      if (now.state === 'failed' && state !== 'failed')
        throw new Error(`${String(now.failure)}; the agent said:\n${world.server.log()}`);
      return now.state === state;
    });
    return now;
  }
  const volumes = (databaseId: string) =>
    world.fixture.database.runTenant(world.fixture.organizationId, () =>
      world.fixture.database.client.volume.findMany({
        where: { databaseId },
        orderBy: { createdAt: 'asc' },
      }),
    );

  it('holds every row of the backup, in a later version, beside the one it comes from', async () => {
    const copy = await restored({ name: 'orders-copy', major: '18' });
    expect(copy.state).toBe('restoring');
    expect(await becomes(copy, 'running')).toMatchObject({
      major: '18',
      memoryBytes: 256 * 2 ** 20,
      restore: { backupId, state: 'succeeded' },
    });
    expect(await world.psql(copy.id, SUMS)).toBe(sums);
    expect(await world.psql(copy.id, 'SHOW server_version')).toMatch(/^18\./);
    // The application's login owns what came back, and it is written to like any other.
    expect(
      await world.psql(
        copy.id,
        "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'public'",
      ),
    ).toMatch(/^app/);
    expect(await world.psql(source.id, SUMS)).toBe(sums);
    expect((await read(source)).state).toBe('running');
  }, 240_000);

  it('begins again in another volume once its agent was stopped in the middle', async () => {
    let waiting: ServerResponse | undefined;
    world.front.intercept((request, response) => {
      if (request.method !== 'GET' || waiting) return false;
      waiting = response;
      return true;
    });
    const copy = await restored({ name: 'orders-again' });
    await world.until('the server reads a part', () => Promise.resolve(waiting !== undefined));
    const refused = await world.fixture.post(`${path(copy)}/stop`, 'owner', {}).expect(409);
    expect(refused.body).toMatchObject({ code: 'database_busy' });
    await world.server.restartAgent();
    waiting?.destroy();
    world.front.intercept(undefined);
    expect((await becomes(copy, 'failed')).failure).toMatch(/agent stopped/);

    await world.fixture.post(`${path(copy)}/start`, 'owner', {}).expect(200);
    await becomes(copy, 'running');
    expect(await world.psql(copy.id, SUMS)).toBe(sums);
    const [first, second] = await volumes(copy.id);
    expect(first).toMatchObject({ detachedAt: expect.any(Date) as Date });
    expect(second).toMatchObject({ name: 'data', detachedAt: null });
    // The first try's is still there, for whoever deletes it.
    expect(first.dockerName).not.toBe(second.dockerName);
  }, 300_000);

  it('brings a deleted database back under its name', async () => {
    const { fixture } = world;
    const { token } = (
      await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'database.delete',
          target: source.id,
          name: 'orders-db',
        })
        .expect(201)
    ).body as { token: string };
    await fixture.post(`${path(source)}/delete`, 'owner', { confirmation: token }).expect(202);
    await world.until(
      'the database is gone',
      async () => (await fixture.get(path(source))).status === 404,
    );
    const listed = (await fixture.get(`${fixture.environment}/backups`).expect(200)).body as {
      items: { id: string; databaseId: string | null; databaseName: string }[];
    };
    expect(listed.items).toEqual([
      expect.objectContaining({ id: backupId, databaseId: null, databaseName: 'orders-db' }),
    ]);
    const back = await restored({ name: 'orders-db' });
    expect(await becomes(back, 'running')).toMatchObject({ major: '17' });
    expect(await world.psql(back.id, SUMS)).toBe(sums);
    source = back;
  }, 300_000);

  describe('in place of a database', () => {
    /** Asks for the restore with the name typed. */
    const inPlace = async (backup: string) => {
      const { fixture } = world;
      const confirmed = await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'database.restore',
          target: source.id,
          name: 'orders-db',
        })
        .expect(201);
      const { token: confirmation } = confirmed.body as { token: string };
      const asked = await fixture
        .post(`${path(source)}/backups/${backup}/restore`, 'owner', { confirmation })
        .expect(202);
      expect(asked.body).toMatchObject({ state: 'running', restore: { state: 'restoring' } });
    };
    /** Until the restore ended and its other container is gone. What it answers meanwhile. */
    async function ends(): Promise<{ shown: Shown; during: Set<string> }> {
      const during = new Set<string>();
      let shown = source;
      await world.until('the restore ended', async () => {
        shown = await read(source);
        if (shown.restore?.state === 'restoring')
          try {
            during.add(await world.psql(source.id, 'SELECT count(*) FROM later'));
          } catch (error: unknown) {
            // Only the switch may take its container away, begun since the state was read.
            const { state, restore } = await read(source);
            if (state === 'running' && restore?.state === 'restoring') throw error;
          }
        const containers = await world.server.containers(source.id, DATABASE_OWNER);
        return /succeeded|failed/.test(shown.restore?.state ?? '') && containers.length === 1;
      });
      return { shown, during };
    }
    const later = () =>
      world.psql(source.id, "SELECT string_agg(text, ',' ORDER BY text) FROM later");
    let backup: string;

    beforeAll(async () => {
      backup = await backedUp(source);
      // What the backup does not hold, and what it would bring back.
      await world.psql(
        source.id,
        "CREATE TABLE later AS SELECT 'written since' AS text",
        'DELETE FROM notes WHERE n > 10',
      );
    }, 240_000);

    it('goes on as it was when the restored one does not run', async () => {
      const actions = world.fixture.app.get(AgentActions);
      const enqueue = actions.enqueue.bind(actions);
      // The new container runs on the new volume, and then its last step is refused.
      const spy = vi.spyOn(actions, 'enqueue').mockImplementation((input, now) => {
        const { action, idempotencyKey } = input;
        if (
          action.case === 'configureDatabase' &&
          /^db:[^:]+:[0-9]+:configure$/.test(idempotencyKey)
        )
          action.value.database = 'absent';
        return enqueue(input, now);
      });
      try {
        await inPlace(backup);
        const { shown, during } = await ends();
        expect(shown).toMatchObject({
          state: 'running',
          restore: {
            state: 'failed',
            failure: expect.stringMatching(/does not exist in its container/) as string,
          },
        });
        expect([...during]).toEqual(['1']);
      } finally {
        spy.mockRestore();
      }
      expect(await later()).toBe('written since');
      expect(await world.psql(source.id, 'SELECT count(*) FROM notes')).toBe('10');
    }, 300_000);

    it('never stops when its agent does, in the middle of the restore', async () => {
      let waiting: ServerResponse | undefined;
      world.front.intercept((request, response) => {
        if (request.method !== 'GET' || waiting) return false;
        waiting = response;
        return true;
      });
      await inPlace(backup);
      await world.until('the server reads a part', () => Promise.resolve(waiting !== undefined));
      const refused = await world.fixture.post(`${path(source)}/restart`, 'owner', {}).expect(409);
      expect(refused.body).toMatchObject({ code: 'database_busy' });
      const before = await world.psql(source.id, 'SELECT pg_postmaster_start_time()');
      await world.server.restartAgent();
      waiting?.destroy();
      world.front.intercept(undefined);
      const { shown } = await ends();
      expect(shown).toMatchObject({
        state: 'running',
        restore: {
          state: 'failed',
          failure: expect.stringMatching(/agent stopped/) as string,
        },
      });
      expect(await world.psql(source.id, 'SELECT pg_postmaster_start_time()')).toBe(before);
      expect(await later()).toBe('written since');
    }, 300_000);

    it('then serves the whole of the backup, and keeps what it held beside it', async () => {
      await inPlace(backup);
      const { shown, during } = await ends();
      expect(shown).toMatchObject({ state: 'running', restore: { state: 'succeeded' } });
      // It answered with its own data until the switch.
      expect([...during]).toEqual(['1']);
      expect(await world.psql(source.id, SUMS)).toBe(sums);
      expect(await world.psql(source.id, "SELECT to_regclass('later') IS NULL")).toBe('t');
      const kept = (await volumes(source.id)).filter(({ detachedAt }) => detachedAt !== null);
      // What it held is named after it (orders-db-data-…), the restores' own volumes restored-….
      expect(kept.map(({ name }) => name.replace('orders-db-', '').replace(/-.*/, ''))).toEqual([
        'data',
        'restored',
        'restored',
      ]);
      // A new backup of what it serves now works like any other.
      await backedUp(source);
      // Neither an address, a key nor a line of an archive in what the server logged.
      expect(world.server.log()).not.toMatch(/X-Amz|AGE-SECRET|age1pq1|shipkeep-backup 1/);
    }, 400_000);
  });
});
