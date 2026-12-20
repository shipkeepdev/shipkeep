import type { ServerResponse } from 'node:http';

import { type BackedUpServer, backedUpServer } from '../../testing/backed-up-server';
import { DATABASE_OWNER } from '../../testing/real-server';

import { BackupSchedules } from './application/backup-schedules';
import { scratchName } from './domain/restore-test';

interface Test {
  readonly state: string;
  readonly reason: string | null;
  readonly expectedTables: number | null;
  readonly foundTables: number | null;
  readonly clearing: boolean;
}
interface Shown {
  readonly id: string;
  readonly state: string;
  readonly failure: { readonly reason: string } | null;
  readonly restoreTest: Test | null;
}

/**
 * Restore tests for real (ADR 0038, section 7, M5.3e): the control plane and its workers, the agent,
 * PostgreSQL in Docker and an S3 storage over HTTPS. What a test makes is looked for in Docker.
 */
describe('a restore test on a real server', () => {
  let world: BackedUpServer;
  let databaseId: string;
  let path: string;
  const made: string[] = [];

  beforeAll(async () => {
    world = await backedUpServer();
    const { fixture } = world;
    const created = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'orders-db',
        engine: 'postgresql',
        memoryBytes: 256 * 2 ** 20,
        diskBytes: 2 ** 30,
      })
      .expect(201);
    ({ id: databaseId } = created.body as { id: string });
    world.server.adopt(databaseId, DATABASE_OWNER);
    path = `${fixture.environment}/databases/${databaseId}`;
    await world.until('the database runs', async () => {
      const { body } = await fixture.get(path).expect(200);
      const { state, failure } = body as { state: string; failure: string | null };
      if (failure) throw new Error(`${failure}; the agent said:\n${world.server.log()}`);
      return state === 'running';
    });
    // Two parts of an archive: pg_dump does not compress random bytes away.
    await world.psql(
      databaseId,
      'CREATE EXTENSION pgcrypto',
      'CREATE TABLE notes AS SELECT n FROM generate_series(1, 2000) n',
      'CREATE TABLE days(day date) PARTITION BY RANGE (day)',
      'CREATE TABLE days_all PARTITION OF days DEFAULT',
      'CREATE VIEW seen AS SELECT 1 AS one',
      `CREATE TABLE blobs AS SELECT n, gen_random_bytes(1024) AS bytes
         FROM generate_series(1, 24000) n`,
    );
    await fixture
      .post(`${path}/backup-schedule`, 'owner', { cron: '0 3 * * *', restoreTests: true })
      .expect(204);
  }, 400_000);
  afterAll(async () => {
    const { server, front } = world as BackedUpServer | Record<string, undefined>;
    front?.intercept(undefined);
    // What a test that failed left behind.
    for (const name of made) {
      await server?.docker
        .getContainer(name)
        .remove({ force: true })
        .catch(() => undefined);
      await server?.docker
        .getVolume(name)
        .remove()
        .catch(() => undefined);
    }
    await (world as BackedUpServer | undefined)?.close();
  }, 120_000);

  const tenant = <T>(work: () => Promise<T>) =>
    world.fixture.database.runTenant(world.fixture.organizationId, work);
  /** What a due time does, without waiting for three in the morning. Returns the backup. */
  async function due(): Promise<Shown> {
    const { fixture } = world;
    const { id } = await tenant(() =>
      fixture.database.client.backupSchedule.findFirstOrThrow({ select: { id: true } }),
    );
    const run = fixture.app.get(BackupSchedules).run(fixture.organizationId, id);
    expect(await run).toBe('done');
    const { body } = await fixture.get(`${path}/backups`).expect(200);
    const [backup] = (body as { items: Shown[] }).items;
    made.push(scratchName(backup.id));
    return backup;
  }
  /** The backup once its test has ended and nothing of it should be left. */
  async function tested({ id }: Shown): Promise<Test | null> {
    let test: Test | null = null;
    await world.until('the backup was tested', async () => {
      const { body } = await world.fixture.get(`${path}/backups/${id}`).expect(200);
      const backup = body as Shown;
      if (backup.state === 'failed')
        throw new Error(`${String(backup.failure?.reason)}:\n${world.server.log()}`);
      test = backup.restoreTest;
      return test !== null && test.state !== 'running' && !test.clearing;
    });
    return test;
  }
  /** Every scratch container and volume of this test that Docker has, whatever its state. */
  async function left(): Promise<string[]> {
    const { docker } = world.server;
    const filters = { label: ['sk.scratch=true'] };
    const containers = await docker.listContainers({ all: true, filters });
    const { Volumes: volumes } = await docker.listVolumes({ filters });
    const names = [
      ...containers.flatMap(({ Names }) => Names.map((name) => name.replace(/^\//, ''))),
      ...volumes.map(({ Name }) => Name),
    ];
    return names.filter((name) => made.includes(name));
  }
  const rows = () => world.psql(databaseId, 'SELECT count(*) FROM notes');

  it('brings every table back, and leaves nothing in Docker', async () => {
    expect(await tested(await due())).toMatchObject({
      state: 'passed',
      reason: null,
      expectedTables: 4,
      foundTables: 4,
    });
    expect(await left()).toEqual([]);
    expect(await rows()).toBe('2000');
    const { body } = await world.fixture.get(path).expect(200);
    expect(body).toMatchObject({
      state: 'running',
      backup: { restoreTests: { enabled: true, level: 'current' } },
    });
  }, 240_000);

  it('leaves nothing either when the agent stops while it restores', async () => {
    // A week later.
    await tenant(() =>
      world.fixture.database.client.backup.updateMany({
        data: { createdAt: new Date(Date.now() - 8 * 24 * 3_600_000) },
      }),
    );
    await tenant(() =>
      world.fixture.database.client.backupSchedule.updateMany({ data: { lastRunAt: null } }),
    );
    let held: ServerResponse | undefined;
    world.front.intercept((request, response) => {
      // A part of the archive: the control plane itself only lists what an upload holds.
      if (request.method !== 'GET' || !request.headers.range || held) return false;
      held = response;
      return true;
    });
    const backup = await due();
    await world.until('the server reads the archive', () => Promise.resolve(held !== undefined));
    expect(await left()).toHaveLength(2);
    const name = scratchName(backup.id);
    const container = await world.server.docker.getContainer(name).inspect();
    expect(container.HostConfig).toMatchObject({
      NetworkMode: 'none',
      Memory: 256 * 2 ** 20,
      RestartPolicy: { Name: expect.stringMatching(/^(no)?$/) as string },
    });
    expect(container.Config.Labels).not.toHaveProperty(DATABASE_OWNER);
    await world.server.restartAgent();
    world.front.intercept(undefined);
    held?.destroy();
    expect(await tested(backup)).toMatchObject({ state: 'skipped', reason: 'interrupted' });
    expect(await left()).toEqual([]);
    expect(await rows()).toBe('2000');
    // Neither what opens the archive nor a line of it, in what the server logged.
    expect(world.server.log()).not.toMatch(/X-Amz|AGE-SECRET|shipkeep-backup 1/);
  }, 300_000);
});
