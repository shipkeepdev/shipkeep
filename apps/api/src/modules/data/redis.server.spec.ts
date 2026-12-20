import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { getContainerRuntimeClient } from 'testcontainers';

import { type BackedUpServer, backedUpServer } from '../../testing/backed-up-server';
import { DATABASE_OWNER } from '../../testing/real-server';

import { DATABASE_LOGINS, type DatabaseLoginStore } from './application/ports';
import { newPassword } from './domain/database';
import { dataMemoryBytes } from './domain/engine-runtime';

interface Shown {
  readonly id: string;
  readonly state: string;
  readonly failure: string | null;
  readonly address: string;
  readonly image: string;
  readonly dataMemoryBytes: number | null;
}

const NAME = 'shop-redis';
const MEMORY = 2 ** 29;
const OLDER =
  'redis:8.2.12-bookworm@sha256:b5f8ef9acac81e0c2fde20f83f69e9c7dc6491f9a8e21c1f7e2cad20605edfa3';
/** 20,000 values that hardly compress, of 600 bytes. */
const FILL = `local x = 7 for i = 1, 20000 do local t = {} for j = 1, 150 do
  x = (x * 1103515245 + 12345) % 2147483648 t[j] = struct.pack('>I4', x) end
  redis.call('SET', 'blob:' .. i, table.concat(t)) end return 1`;

/**
 * Redis for real (ADR 0038, M5.1i), with the least memory it is offered with: the control plane and its
 * workers, the agent, the official image in Docker and an S3 storage over HTTPS. What an application
 * does here goes over the network, with the login it would be given.
 */
describe('Redis on a real server', () => {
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
  /** One command as the application's login, at the database's address. */
  async function ask(one: Shown, command: readonly string[], password?: string): Promise<string> {
    const client = (await getContainerRuntimeClient()).container;
    const secret = password ?? (await login(one)).password.expose();
    const { output } = await client.exec(
      client.getById(await container(one)),
      ['redis-cli', '-h', one.address, '--user', 'app', '--no-auth-warning', ...command],
      { env: { REDISCLI_AUTH: secret } },
    );
    return output.trim();
  }
  const version = async (one: Shown) =>
    /redis_version:([0-9.]+)/.exec(await ask(one, ['INFO', 'server']))?.[1];
  /** The same data gives the same number. */
  const digest = (one: Shown) =>
    ask(one, [
      'EVAL',
      `local s = '' for i = 1, 20000 do s = redis.sha1hex(s .. redis.call('GET', 'blob:' .. i)) end return s`,
      '0',
    ]);

  it('is created with the least memory, and answers to its login', async () => {
    database = await created(`${at()}/databases`, {
      name: NAME,
      engine: 'redis',
      memoryBytes: MEMORY,
      diskBytes: 2 ** 30,
    });
    await becomes(database, 'running');
    expect(await ask(database, ['EVAL', FILL, '0'])).toBe('1');
    expect(await ask(database, ['HSET', 'cart', 'kept', 'yes'])).toBe('1');
    const wrong = newPassword(randomBytes(32)).expose();
    expect(await ask(database, ['GET', 'cart'], wrong)).toMatch(/WRONGPASS/);
    expect(await ask(database, ['ACL', 'LIST'])).toMatch(/NOPERM/);
  }, 400_000);

  it('refuses writes once its part of the memory is full, and loses nothing', async () => {
    const limit = dataMemoryBytes('redis', MEMORY);
    expect((await read(database)).dataMemoryBytes).toBe(limit);
    expect(await ask(database, ['INFO', 'memory'])).toContain(`maxmemory:${String(limit)}`);
    const before = await digest(database);
    const more = `for i = 1, 2000 do redis.call('SET', 'more:' .. ARGV[1] .. ':' .. i, string.rep('x', 900)) end`;
    let said = '';
    for (let round = 0; round < 200 && !said.includes('OOM'); round++)
      said = await ask(database, ['EVAL', more, '0', String(round)]);
    expect(said).toMatch(/OOM command not allowed/);
    expect(await ask(database, ['SET', 'refused', '1'])).toMatch(/OOM command not allowed/);
    expect(await digest(database)).toBe(before);
    expect(
      await ask(database, [
        'EVAL',
        `local n = 0 local c = '0' repeat local r = redis.call('SCAN', c, 'MATCH', 'more:*', 'COUNT', 1000) c = r[1]
         for _, k in ipairs(r[2]) do redis.call('UNLINK', k) n = n + 1 end until c == '0' return n > 0`,
        '0',
      ]),
    ).toBe('1');
    await world.until('it takes writes again', async () =>
      (await ask(database, ['SET', 'taken', '1'])).startsWith('OK'),
    );
  }, 200_000);

  it('is updated to the newer image of its version, with all it may do', async () => {
    const { image } = await read(database);
    const before = await digest(database);
    await admin.query('UPDATE databases SET image = $2 WHERE id = $1', [database.id, OLDER]);
    await world.fixture.post(`${path(database)}/restart`, 'owner', {}).expect(200);
    await becomes(database, 'running');
    expect(await version(database)).toBe('8.2.12');
    await world.fixture.post(`${path(database)}/update`, 'owner', {}).expect(200);
    await becomes(database, 'running');
    expect(await version(database)).toBe(/:([0-9.]+)-/.exec(image)?.[1]);
    expect(await digest(database)).toBe(before);
    expect(await ask(database, ['HSET', 'cart', 'after', 'yes'])).toBe('1');
  }, 400_000);

  it('changes its password for another, which the old one does not outlive', async () => {
    const { password: old } = await login(database);
    await world.fixture.post(`${path(database)}/rotate-password`, 'owner', {}).expect(200);
    await becomes(database, 'running');
    expect((await login(database)).name).toBe('app');
    expect(await ask(database, ['HLEN', 'cart'])).toBe('2');
    expect(await ask(database, ['PING'], old.expose())).toMatch(/WRONGPASS/);
  }, 200_000);

  it('is backed up, and restored into another database', async () => {
    const before = await digest(database);
    const asked = await world.fixture.post(`${path(database)}/backups`, 'owner', {}).expect(201);
    ({ id: backupId } = asked.body as { id: string });
    await world.until('the backup succeeded', async () => {
      const { state, failure } = (
        await world.fixture.get(`${path(database)}/backups/${backupId}`).expect(200)
      ).body as { state: string; failure: { reason: string } | null };
      if (state === 'failed') throw new Error(String(failure?.reason));
      return state === 'succeeded';
    });
    const copy = await created(`${at()}/backups/${backupId}/restore`, { name: `${NAME}-copy` });
    await becomes(copy, 'running');
    expect(await digest(copy)).toBe(before);
    expect(await ask(copy, ['HGETALL', 'cart'])).toBe('kept\nyes\nafter\nyes');
    // What came back is written down: it is there after a restart.
    await world.fixture.post(`${path(copy)}/restart`, 'owner', {}).expect(200);
    await becomes(copy, 'running');
    expect(await digest(copy)).toBe(before);
    await world.fixture.post(`${path(copy)}/stop`, 'owner', {}).expect(200);
    await becomes(copy, 'stopped');
  }, 400_000);

  it('takes its backup back in place', async () => {
    const before = await digest(database);
    await ask(database, ['HSET', 'cart', 'since', 'yes']);
    await ask(database, ['DEL', 'blob:1']);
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
    expect(await ask(database, ['HLEN', 'cart'])).toBe('2');
  }, 400_000);

  it('never went over its memory, and shows its password nowhere', async () => {
    const { password } = await login(database);
    const inspected = await world.server.docker.getContainer(await container(database)).inspect();
    expect(inspected).toMatchObject({ RestartCount: 0, State: { OOMKilled: false } });
    for (const text of [JSON.stringify(inspected), world.server.log()])
      expect(text).not.toContain(password.expose());
    expect(inspected.HostConfig.PortBindings ?? {}).toEqual({});
  });

  it('is given more memory, with the part that its data may fill, and keeps all it holds', async () => {
    const before = await digest(database);
    const size = { memoryBytes: 2 * MEMORY, diskBytes: 2 ** 31 };
    await world.fixture.post(`${path(database)}/resize`, 'owner', size).expect(200);
    const limit = dataMemoryBytes('redis', 2 * MEMORY);
    expect(await becomes(database, 'running')).toMatchObject({
      dataMemoryBytes: limit,
      resizeFailure: null,
    });
    expect(await ask(database, ['INFO', 'memory'])).toContain(`maxmemory:${String(limit)}`);
    expect(await digest(database)).toBe(before);
    expect(await ask(database, ['SET', 'taken', '2'])).toBe('OK');
  }, 400_000);
});
