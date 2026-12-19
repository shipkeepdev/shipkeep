import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { DATABASE_OWNER, type RealServer, realServer } from '../../testing/real-server';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { environmentNetwork } from '../deployments/domain/container-plan';
import { IssueJoinToken } from '../fleet/application/issue-join-token';
import { AgentGateway } from '../fleet/interface/agent-gateway';

import { DATABASE_LOGINS, type DatabaseLoginStore } from './application/ports';
import { DatabaseWorker } from './infrastructure/database-worker';

/**
 * A managed PostgreSQL for real (ADR 0038, M5.1d): the control plane and its worker, the agent
 * built from this repository and Docker. A client in another container of the environment reaches it
 * by its address with the application's login, and what it writes outlives every way the database
 * stops and starts.
 */
describe('a managed database on a real server', () => {
  const previous: Record<string, string | undefined> = {};
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let server: RealServer;
  let gateway: AgentGateway;
  let path: string;
  let database: { id: string; address: string; image: string };
  let password: string;

  beforeAll(async () => {
    // One port for the whole test: the gateway comes back on it after an outage.
    const address = `127.0.0.1:${String(await freePort())}`;
    for (const [name, value] of Object.entries({
      AGENT_GATEWAY_ADDR: address,
      AGENT_GATEWAY_SERVER_NAME: '127.0.0.1',
    })) {
      previous[name] = process.env[name];
      process.env[name] = value;
    }
    fixture = await tenantHttpFixture();
    gateway = fixture.app.get(AgentGateway);
    await gateway.start();
    await fixture.app.get(DatabaseWorker).start();
    const token = await fixture.app.get(IssueJoinToken).execute({
      organizationId: fixture.organizationId,
      actor: { kind: 'user', id: fixture.actors.owner.id },
    });
    server = await realServer({
      name: 'real-server',
      gateway: address,
      fingerprint: token.caFingerprint,
      joinToken: token.value.expose(),
      network: environmentNetwork(fixture.environmentId),
    });
    await until('the server is ready', async () => {
      const nodes = await fixture.get(`${fixture.root}/nodes`, 'owner').expect(200);
      return (nodes.body as { items: { status: string }[] }).items[0]?.status === 'ready';
    });
  }, 300_000);
  afterAll(async () => {
    try {
      await (server as RealServer | undefined)?.close();
    } finally {
      try {
        await (fixture as typeof fixture | undefined)?.close();
      } finally {
        for (const [name, value] of Object.entries(previous))
          if (value === undefined) Reflect.deleteProperty(process.env, name);
          else process.env[name] = value;
      }
    }
  }, 120_000);

  async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 360; attempt++) {
      if (await ready()) return;
      await delay(500);
    }
    throw new Error(`timed out waiting until ${what}; the agent said:\n${server.log()}`);
  }
  async function becomes(state: string): Promise<void> {
    await until(`the database is ${state}`, async () => {
      const answer = await fixture.get(path).expect(200);
      const { state: now, failure } = answer.body as { state: string; failure: string | null };
      if (now === 'failed' && state !== 'failed')
        throw new Error(`${String(failure)}; the agent said:\n${server.log()}`);
      return now === state;
    });
  }
  const operate = async (operation: string, state: string) => {
    await fixture.post(`${path}/${operation}`, 'owner', {}).expect(200);
    await becomes(state);
  };
  /** Runs SQL as the application's login from a container of its own, as an application would. */
  async function sql(statement: string, secret = password): Promise<{ code: number; out: string }> {
    const client = await server.docker.createContainer({
      // As the agent pulled it: by digest, without the tag.
      Image: database.image.replace(/:[^@]+@/, '@'),
      User: 'postgres',
      Env: [`PGPASSWORD=${secret}`, 'PGCONNECT_TIMEOUT=5'],
      Entrypoint: ['psql'],
      Cmd: ['-XAtq', '-h', database.address, '-U', 'app', '-d', 'app', '-c', statement],
      HostConfig: { NetworkMode: environmentNetwork(fixture.environmentId) },
    });
    try {
      await client.start();
      const { StatusCode } = (await client.wait()) as { StatusCode: number };
      const logs = await client.logs({ stdout: true, stderr: true });
      // Each frame of the log has a header of eight bytes.
      let out = '';
      for (let at = 0; at + 8 <= logs.length; at += 8 + logs.readUInt32BE(at + 4))
        out += logs.subarray(at + 8, at + 8 + logs.readUInt32BE(at + 4)).toString();
      return { code: StatusCode, out: out.trim() };
    } finally {
      await client.remove({ force: true, v: true });
    }
  }
  const rows = () => sql('SELECT note FROM notes ORDER BY note');
  const container = async () => {
    const all = await server.containers(database.id, DATABASE_OWNER);
    expect(all).toHaveLength(1);
    return all[0];
  };

  it('is created through the API, and answers at its address to its login alone', async () => {
    const created = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'orders-db',
        engine: 'postgresql',
        memoryBytes: 256 * 2 ** 20,
        diskBytes: 2 ** 30,
      })
      .expect(201);
    database = created.body as typeof database;
    server.adopt(database.id);
    path = `${fixture.environment}/databases/${database.id}`;
    await becomes('running');
    const [login] = await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app.get<DatabaseLoginStore>(DATABASE_LOGINS).list({
        organizationId: fixture.organizationId,
        environmentId: fixture.environmentId,
        databaseId: database.id,
      }),
    );
    password = login.password.expose();
    expect(database.address).toBe('orders-db.production.project.internal');
    expect(await sql("CREATE TABLE notes (note text); INSERT INTO notes VALUES ('kept')")).toEqual({
      code: 0,
      out: '',
    });
    expect(await rows()).toEqual({ code: 0, out: 'kept' });
    const refused = await sql('SELECT 1', 'x'.repeat(43));
    expect(refused.code).not.toBe(0);
    expect(refused.out).toMatch(/password authentication failed/);
  }, 240_000);

  it('shows its password nowhere on the server, and publishes no port', async () => {
    const { id } = await container();
    const inspected = await server.docker.getContainer(id).inspect();
    for (const text of [JSON.stringify(inspected), server.log()])
      expect(text).not.toContain(password);
    expect(inspected.HostConfig.PortBindings ?? {}).toEqual({});
  });

  it('comes back by itself after a crash, without the control plane, and after the agent', async () => {
    // What the process does when it stops: no agent reaches the control plane any more.
    await gateway.onModuleDestroy();
    const { id } = await container();
    const engine = server.docker.getContainer(id);
    const started = (await engine.inspect()).State.StartedAt;
    await engine.kill();
    await until('the agent starts it again', async () => {
      const { State } = await engine.inspect();
      return State.Running && State.StartedAt !== started;
    });
    await server.restartAgent();
    await until('it answers again', async () => (await rows()).out === 'kept');
    expect((await container()).id).toBe(id);
    await gateway.start();
  }, 240_000);

  it('keeps its data and its address when it restarts', async () => {
    const before = (await container()).id;
    await operate('restart', 'running');
    expect((await container()).id).not.toBe(before);
    expect(await rows()).toEqual({ code: 0, out: 'kept' });
  }, 180_000);

  it('stays stopped through a restart of the agent, and starts again with its data', async () => {
    await operate('stop', 'stopped');
    const { id } = await container();
    await server.restartAgent();
    // The agent's reconciler passes every 30 seconds.
    await delay(35_000);
    expect((await server.docker.getContainer(id).inspect()).State.Running).toBe(false);
    await operate('start', 'running');
    expect(await rows()).toEqual({ code: 0, out: 'kept' });
  }, 240_000);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === 'string') throw new Error('no free port');
  return address.port;
}
