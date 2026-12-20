import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { release } from 'node:os';

import { Client } from 'pg';
import { getContainerRuntimeClient } from 'testcontainers';

import { type BackedUpServer, backedUpServer } from '../../testing/backed-up-server';
import { DATABASE_OWNER } from '../../testing/real-server';

import { DATABASE_LOGINS, type DatabaseLoginStore } from './application/ports';
import { newPassword } from './domain/database';
import { unfitFor } from './domain/image-requirements';

interface Shown {
  readonly id: string;
  readonly state: string;
  readonly failure: string | null;
  readonly address: string;
  readonly image: string;
  readonly rotationWaits: boolean;
}

const NAME = 'shop-mongodb';
const GiB = 2 ** 30;
const OLDER =
  'mongo:9.0.8-resolute@sha256:0d40829ed84f1f8fe9f6ebc5d2a7839e55751bf350c22ba61306128040ba878d';

/** Whether the images refuse this machine's kernel. CI has none of those, and never skips these tests. */
function refusesThisKernel(): boolean {
  const upstream = '/proc/version_signature';
  const facts = {
    cpu_features: 'avx',
    kernel_version: release(),
    ...(existsSync(upstream)
      ? { kernel_upstream_version: readFileSync(upstream, 'utf8').trim().split(' ').at(-1) }
      : {}),
  };
  return !process.env['CI'] && unfitFor({ engine: 'mongodb', major: '9.0' }, facts) !== undefined;
}

/**
 * MongoDB for real (ADR 0038, M5.1j), with the least memory and disk it is offered with: the control
 * plane and its workers, the agent, the official image in Docker and an S3 storage over HTTPS. What an
 * application does here goes over the network, with the address and the login it would be given.
 */
describe.skipIf(refusesThisKernel())('MongoDB on a real server', () => {
  let world: BackedUpServer;
  let admin: Client;
  let database: Shown;
  let backupId: string;

  beforeAll(async () => {
    world = await backedUpServer();
    admin = new Client({ connectionString: world.fixture.databaseUrl });
    await admin.connect();
  }, 400_000);
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (world as BackedUpServer | undefined)?.close();
  }, 120_000);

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
    await world.until(`it is ${state}`, async () => {
      now = await read(one);
      if (now.state === 'failed' && state !== 'failed')
        throw new Error(`${String(now.failure)}; the agent said:\n${world.server.log()}`);
      return now.state === state;
    });
    return now as Shown;
  }
  const container = (one: Pick<Shown, 'id'>) =>
    world.fixture.database.runTenant(world.fixture.organizationId, async () => {
      const { container: placed } = await world.fixture.database.client.allocation.findFirstOrThrow(
        { where: { databaseId: one.id, state: 'placed' }, select: { container: true } },
      );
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
  /**
   * What a script prints, run by an application at the database's address: `db` is its database. The
   * code of the error instead, when there is one.
   */
  async function ask(
    one: Shown,
    script: string,
    given?: { name: string; password: string },
  ): Promise<string> {
    const client = (await getContainerRuntimeClient()).container;
    const now = given ? undefined : await login(one);
    const user = given ?? { name: now?.name ?? '', password: now?.password.expose() ?? '' };
    const { output } = await client.exec(
      client.getById(await container(one)),
      [
        ...['mongosh', '--quiet', '--norc', '--nodb', '--eval'],
        `try { const db = new Mongo(process.env.DATABASE_URL).getDB('app'); ${script} } catch (e) { print(e.codeName || e.name); }`,
      ],
      {
        env: {
          HOME: '/tmp',
          DATABASE_URL: `mongodb://${user.name}:${user.password}@${one.address}:27017/app?directConnection=true`,
        },
      },
    );
    return output.trim();
  }
  const version = (one: Shown) => ask(one, 'print(db.version());');
  /** The same data gives the same number. */
  const digest = (one: Shown) =>
    ask(
      one,
      `const sum = require('crypto').createHash('sha256');
       db.blobs.find().sort({ _id: 1 }).forEach((d) => sum.update(d.x)); print(sum.digest('hex'));`,
    );
  async function backUp(one: Shown): Promise<string> {
    const asked = await world.fixture.post(`${path(one)}/backups`, 'owner', {}).expect(201);
    return (asked.body as { id: string }).id;
  }
  const backup = async (one: Shown, id: string) =>
    (await world.fixture.get(`${path(one)}/backups/${id}`).expect(200)).body as {
      state: string;
      failure: { reason: string } | null;
    };
  async function backedUp(one: Shown, id: string) {
    await world.until('the backup succeeded', async () => {
      const { state, failure } = await backup(one, id);
      if (state === 'failed') throw new Error(String(failure?.reason));
      return state === 'succeeded';
    });
    return backup(one, id);
  }

  it('is created with the least room, and answers to its login alone', async () => {
    database = await created(`${at()}/databases`, {
      name: NAME,
      engine: 'mongodb',
      memoryBytes: GiB,
      diskBytes: 5 * GiB,
    });
    await becomes(database, 'running');
    const fill = `for (let k = 0; k < 20; k++) db.blobs.insertMany(Array.from({ length: 500 }, (_, i) => ({ _id: k * 500 + i, x: require('crypto').randomBytes(900).toString('base64') })));
      db.blobs.createIndex({ x: 1 }); db.carts.insertOne({ _id: 'kept' }); print(db.blobs.countDocuments());`;
    expect(await ask(database, fill)).toBe('10000');
    // Transactions come with the set it runs as.
    const transaction = `const s = db.getMongo().startSession(), a = s.getDatabase('app'); s.startTransaction();
      a.carts.insertOne({ _id: 'paid' }); a.blobs.updateOne({ _id: 0 }, { $set: { paid: true } }); s.commitTransaction(); print(db.carts.countDocuments());`;
    expect(await ask(database, transaction)).toBe('2');
    const wrong = { name: 'app', password: newPassword(randomBytes(32)).expose() };
    expect(await ask(database, 'db.carts.findOne();', wrong)).toBe('AuthenticationFailed');
    // Its administrator is let in from inside alone, and the application administers nothing.
    for (const script of [
      `db.getSiblingDB('admin').runCommand({ usersInfo: 1 });`,
      `db.getSiblingDB('other').x.insertOne({});`,
      `db.adminCommand({ shutdown: 1 });`,
    ])
      expect(await ask(database, script), script).toBe('Unauthorized');
  }, 400_000);

  it('is updated to the newer image of its version, with all it holds', async () => {
    const { image } = await read(database);
    const before = await digest(database);
    await admin.query('UPDATE databases SET image = $2 WHERE id = $1', [database.id, OLDER]);
    await world.fixture.post(`${path(database)}/restart`, 'owner', {}).expect(200);
    await becomes(database, 'running');
    expect(await version(database)).toBe('9.0.8');
    await world.fixture.post(`${path(database)}/update`, 'owner', {}).expect(200);
    await becomes(database, 'running');
    expect(await version(database)).toBe(/:([0-9.]+)-/.exec(image)?.[1]);
    expect(await digest(database)).toBe(before);
  }, 400_000);

  it('changes its login for another, which the old one does not outlive', async () => {
    const { name, password } = await login(database);
    await world.fixture.post(`${path(database)}/rotate-password`, 'owner', {}).expect(200);
    await becomes(database, 'running');
    expect((await login(database)).name).not.toBe(name);
    expect(await ask(database, 'print(db.carts.countDocuments());')).toBe('2');
    expect(await ask(database, 'db.carts.findOne();', { name, password: password.expose() })).toBe(
      'AuthenticationFailed',
    );
  }, 200_000);

  it('is backed up, and restored into another database', async () => {
    const before = await digest(database);
    backupId = await backUp(database);
    // Its password waits for the end of the backup, whenever it is asked.
    await world.fixture.post(`${path(database)}/rotate-password`, 'owner', {}).expect(200);
    await backedUp(database, backupId);
    const counted = await admin.query('SELECT tables FROM backups WHERE id = $1', [backupId]);
    expect(counted.rows).toEqual([{ tables: '2' }]);
    await becomes(database, 'running');
    const copy = await created(`${at()}/backups/${backupId}/restore`, { name: `${NAME}-copy` });
    await becomes(copy, 'running');
    expect(await digest(copy)).toBe(before);
    expect(await ask(copy, 'print(db.carts.countDocuments(), db.blobs.getIndexes().length);')).toBe(
      '2 2',
    );
    await world.fixture.post(`${path(copy)}/stop`, 'owner', {}).expect(200);
    await becomes(copy, 'stopped');
  }, 400_000);

  it('gives a backup up at once when its password leaked', async () => {
    const { name, password } = await login(database);
    const running = await backUp(database);
    await world.fixture
      .post(`${path(database)}/rotate-password`, 'owner', { immediately: true })
      .expect(200);
    await becomes(database, 'running');
    // Over before anybody looked, or cancelled.
    expect(['succeeded', 'cancelled']).toContain((await backup(database, running)).state);
    expect(await ask(database, 'db.carts.findOne();', { name, password: password.expose() })).toBe(
      'AuthenticationFailed',
    );
    expect(await ask(database, 'print(db.carts.countDocuments());')).toBe('2');
  }, 200_000);

  it('takes its backup back in place', async () => {
    const before = await digest(database);
    await ask(
      database,
      `db.carts.insertOne({ _id: 'since' }); db.blobs.deleteMany({ _id: { $lt: 50 } });`,
    );
    const { token } = (
      await world.fixture
        .post(`${world.fixture.root}/confirmations`, 'owner', {
          action: 'database.restore',
          target: database.id,
          name: NAME,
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
    expect(await digest(database)).toBe(before);
    expect(await ask(database, 'print(db.carts.countDocuments());')).toBe('2');
  }, 400_000);

  it('never went over its memory, and shows its password nowhere', async () => {
    const { password } = await login(database);
    const inspected = await world.server.docker.getContainer(await container(database)).inspect();
    expect(inspected).toMatchObject({ RestartCount: 0, State: { OOMKilled: false } });
    for (const text of [JSON.stringify(inspected), world.server.log()])
      expect(text).not.toContain(password.expose());
    expect(inspected.HostConfig.PortBindings ?? {}).toEqual({});
    // One volume. The other that the image declares is in memory, not an anonymous one.
    expect(inspected.Mounts.map(({ Type, Destination }) => [Type, Destination]).sort()).toEqual([
      ['tmpfs', '/data/configdb'],
      ['volume', '/data/db'],
    ]);
  });
});
