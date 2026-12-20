import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { Client } from 'pg';

import { DATABASE_OWNER, type RealServer, realServer } from '../../testing/real-server';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { victoriaLogs } from '../../testing/victoria-logs';
import { environmentNetwork } from '../deployments/domain/container-plan';
import { DeploymentWorker } from '../deployments/infrastructure/deployment-worker';
import { AgentActions } from '../fleet/application/agent-actions';
import { IssueJoinToken } from '../fleet/application/issue-join-token';
import { AgentGateway } from '../fleet/interface/agent-gateway';

import { DATABASE_LOGINS, type DatabaseLoginStore } from './application/ports';
import { ENGINES } from './domain/engine-catalogue';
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
  let logs: Awaited<ReturnType<typeof victoriaLogs>>;
  let path: string;
  let database: { id: string; address: string; image: string };
  let user = 'app';
  let password: string;

  beforeAll(async () => {
    // One port for the whole test: the gateway comes back on it after an outage.
    const address = `127.0.0.1:${String(await freePort())}`;
    logs = await victoriaLogs();
    for (const [name, value] of Object.entries({
      AGENT_GATEWAY_ADDR: address,
      AGENT_GATEWAY_SERVER_NAME: '127.0.0.1',
      VICTORIALOGS_URL: logs.url,
    })) {
      previous[name] = process.env[name];
      process.env[name] = value;
    }
    fixture = await tenantHttpFixture();
    gateway = fixture.app.get(AgentGateway);
    await gateway.start();
    await fixture.app.get(DatabaseWorker).start();
    await fixture.app.get(DeploymentWorker).start();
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
        try {
          await (logs as typeof logs | undefined)?.stop();
        } finally {
          for (const [name, value] of Object.entries(previous))
            if (value === undefined) Reflect.deleteProperty(process.env, name);
            else process.env[name] = value;
        }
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
      Cmd: ['-XAtq', '-h', database.address, '-U', user, '-d', 'app', '-c', statement],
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
  /** The login applications are given now, as the control plane keeps it. */
  async function readLogin(): Promise<void> {
    const logins = await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app.get<DatabaseLoginStore>(DATABASE_LOGINS).list({
        organizationId: fixture.organizationId,
        environmentId: fixture.environmentId,
        databaseId: database.id,
      }),
    );
    expect(logins).toHaveLength(1);
    user = logins[0].name;
    password = logins[0].password.expose();
  }
  const rows = () => sql('SELECT note FROM notes ORDER BY note');
  const container = async () => {
    const all = await server.containers(database.id, DATABASE_OWNER);
    expect(all).toHaveLength(1);
    return all[0];
  };

  /** Writes the version of the engine that runs, from inside, as soon as it takes connections. */
  async function writeVersion(): Promise<void> {
    const engine = server.docker.getContainer((await container()).id);
    for (let attempt = 0; attempt < 30; attempt++) {
      const exec = await engine.exec({
        User: 'postgres',
        Cmd: [
          'psql',
          '-Xqd',
          'app',
          '-c',
          "INSERT INTO notes SELECT 'written by ' || split_part(current_setting('server_version'), ' ', 1)",
        ],
        AttachStdout: true,
        AttachStderr: true,
      });
      const stream = await exec.start({});
      stream.resume();
      await once(stream, 'end');
      if ((await exec.inspect()).ExitCode === 0) return;
      await delay(250);
    }
    throw new Error('the engine took no row');
  }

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
    server.adopt(database.id, DATABASE_OWNER);
    path = `${fixture.environment}/databases/${database.id}`;
    await becomes('running');
    await readLogin();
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

  it('shows its password nowhere on the server, nor in its log, and publishes no port', async () => {
    const { id } = await container();
    const inspected = await server.docker.getContainer(id).inspect();
    // What PostgreSQL wrote while the agent made the login and gave it its password.
    let lines = '';
    await until('its log is in the control plane', async () => {
      const read = await fixture.get(`${path}/logs?limit=500`, 'owner').expect(200);
      lines = JSON.stringify(read.body);
      return lines.includes('password authentication failed');
    });
    expect(lines).toContain('ready to accept connections');
    for (const text of [JSON.stringify(inspected), server.log(), lines])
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

  it('is updated to the newer image of its version, with its data', async () => {
    const version = async () => (await sql('SHOW server_version')).out.split(' ')[0];
    const newest: { image: string } = ENGINES[0].versions[0];
    const { image } = newest;
    // It runs the minor before the catalogue's, as after an upgrade of the control plane.
    const older =
      'postgres:18.6-trixie@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42';
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    await admin.query('UPDATE databases SET image = $2 WHERE id = $1', [database.id, older]);
    await admin.end();
    await operate('restart', 'running');
    expect(await version()).toBe('18.6');

    // The newer one runs, and takes a row before its last step is refused.
    const actions = fixture.app.get(AgentActions);
    const enqueue = actions.enqueue.bind(actions);
    const spy = vi.spyOn(actions, 'enqueue').mockImplementation(async (input, now) => {
      if (input.action.case === 'configureDatabase') {
        spy.mockRestore();
        await writeVersion();
        input.action.value.database = 'absent';
      }
      return enqueue(input, now);
    });
    await operate('update', 'running');
    expect((await fixture.get(path).expect(200)).body).toMatchObject({
      image: older,
      updateFailure: expect.stringMatching(/does not exist in its container/) as string,
    });
    expect(await version()).toBe('18.6');
    expect(await rows()).toEqual({ code: 0, out: 'kept\nwritten by 18.7' });

    await operate('update', 'running');
    expect((await fixture.get(path).expect(200)).body).toMatchObject({ updateFailure: null });
    expect(await version()).toBe('18.7');
    expect(await rows()).toEqual({ code: 0, out: 'kept\nwritten by 18.7' });

    // The next one is an image that runs nothing: by then the container is gone, and the image it
    // had comes back.
    newest.image =
      'gcr.io/distroless/static:18.99@sha256:4c2cd1dee442c9a99924a378c7c126fac8fef14771579ef567c3f2bdd7a5122a';
    try {
      await operate('update', 'running');
    } finally {
      newest.image = image;
    }
    const after = await fixture.get(path).expect(200);
    expect(after.body).toMatchObject({
      image,
      updateFailure: expect.stringMatching(/^The container was not created/) as string,
    });
    expect(await version()).toBe('18.7');
    expect(await rows()).toEqual({ code: 0, out: 'kept\nwritten by 18.7' });
  }, 600_000);

  it('gets another size with its data, its address and its login, or keeps the one it had', async () => {
    const MIB = 2 ** 20;
    const limits = async () => {
      const { id } = await container();
      const { HostConfig } = await server.docker.getContainer(id).inspect();
      const { Memory, NanoCpus, ShmSize } = HostConfig;
      return { id, memory: Memory, cpu: NanoCpus, shared: ShmSize };
    };
    const resize = async (size: object) => {
      const asked = await fixture.post(`${path}/resize`, 'owner', size).expect(200);
      const { state } = asked.body as { state: string };
      await becomes('running');
      return { state, after: (await fixture.get(path).expect(200)).body as object };
    };
    const before = await rows();
    const first = await limits();
    expect(first.memory).toBe(256 * MIB);

    const larger = await resize({ memoryBytes: 512 * MIB, cpuMillis: 500 });
    expect(larger.state).toBe('resizing');
    expect(larger.after).toMatchObject({ memoryBytes: 512 * MIB, resizeFailure: null });
    const second = await limits();
    expect(second).toMatchObject({ memory: 512 * MIB, cpu: 5e8, shared: 128 * MIB });
    expect(second.id).not.toBe(first.id);
    expect(await rows()).toEqual(before);

    // The disk is what its server keeps for it: its container is left alone.
    expect(await resize({ diskBytes: 2 ** 31 })).toMatchObject({
      state: 'running',
      after: { diskBytes: 2 ** 31 },
    });
    expect((await limits()).id).toBe(second.id);

    // One that does not answer with its new limits comes back with those it had.
    const actions = fixture.app.get(AgentActions);
    const enqueue = actions.enqueue.bind(actions);
    const spy = vi.spyOn(actions, 'enqueue').mockImplementation((input, now) => {
      if (input.action.case === 'configureDatabase') {
        spy.mockRestore();
        input.action.value.database = 'absent';
      }
      return enqueue(input, now);
    });
    const undone = await resize({ memoryBytes: 300 * MIB });
    expect(undone.after).toMatchObject({
      memoryBytes: 512 * MIB,
      resizeFailure: expect.stringMatching(/does not exist in its container/) as string,
    });
    expect(await limits()).toMatchObject({ memory: 512 * MIB, shared: 128 * MIB });
    expect(await rows()).toEqual(before);
  }, 600_000);

  describe('with an application that refers to it', () => {
    let application: string;
    let applicationId: string;
    let first: string;

    /**
     * Its release command and its start each write a line through the variable, and nothing else
     * says where the database is. It prints the variable too, as a careless application would. Then
     * it writes all the time, on a connection it keeps and on new ones, and says when one fails.
     */
    const config = (version: string) => {
      const write = (what: string) =>
        `psql "$LEDGER_URL" -qc "INSERT INTO ledger VALUES (DEFAULT, '${version} ${what}')"`;
      return {
        version: 1,
        name: 'ledger',
        build: { type: 'image', image: database.image.replace(/:[^@]+@/, '@') },
        run: {
          port: 8080,
          command: [
            'sh',
            '-c',
            [
              `echo "connects to $LEDGER_URL"; ${write('started')} || exit 1; trap 'exit 0' TERM`,
              `(while sleep 0.2; do echo 'INSERT INTO ticks VALUES (1);'; done | psql "$LEDGER_URL" -q -v ON_ERROR_STOP=1 || echo 'lost its connection') &`,
              `(while sleep 0.2; do psql "$LEDGER_URL" -qc 'INSERT INTO ticks VALUES (2)' || echo 'was refused a connection'; done) &`,
              'wait',
            ].join('\n'),
          ],
        },
        release: {
          command: [
            'sh',
            '-c',
            `psql "$LEDGER_URL" -qc 'CREATE TABLE IF NOT EXISTS ledger (id serial, line text); CREATE TABLE IF NOT EXISTS ticks (kind int, at timestamptz DEFAULT now())' && ${write('released')}`,
          ],
        },
        resources: { cpu: '250m', memory: '64Mi', disk: '64Mi' },
        databases: [{ ref: 'orders-db', env: 'LEDGER_URL' }],
        deploy: { drain_timeout: '1s' },
      };
    };
    const replica = async () => {
      const all = await server.containers(applicationId);
      expect(all).toMatchObject([{ state: 'running' }]);
      return all[0].id;
    };
    /** Runs SQL in the application's container, through the variable it was given. */
    async function query(statement: string): Promise<string[]> {
      const exec = await server.docker.getContainer(await replica()).exec({
        // No pager: on a terminal, it would wait for a key.
        Cmd: ['sh', '-c', 'psql "$LEDGER_URL" -XAtq -P pager=off -c "$1"', 'sh', statement],
        AttachStdout: true,
        AttachStderr: true,
        Tty: true,
      });
      const stream = await exec.start({ Tty: true });
      let out = '';
      for await (const data of stream) out += String(data);
      expect(await exec.inspect()).toMatchObject({ ExitCode: 0 });
      return out.split(/\r?\n/).filter(Boolean);
    }
    const lines = () => query('SELECT line FROM ledger ORDER BY id');
    /** Waits for the end of a deployment, and for the replicas it replaces to be gone. */
    async function ends(answer: { body: unknown }): Promise<string> {
      const { id } = (answer.body as { deployment: { id: string } }).deployment;
      let deployment = {
        state: '',
        error: null as string | null,
        finishedAt: null as string | null,
      };
      await until(`deployment ${id} ends`, async () => {
        const read = await fixture.get(`${application}/deployments/${id}`, 'owner').expect(200);
        deployment = read.body as typeof deployment;
        return deployment.finishedAt !== null;
      });
      expect(deployment).toMatchObject({ state: 'succeeded', error: null });
      return id;
    }
    const deploy = async () =>
      ends(await fixture.post(`${application}/deployments`, 'owner', {}).expect(201));

    it('lets it write and read through its variable, from one release to the next', async () => {
      const created = await fixture
        .post(`${fixture.environment}/applications`, 'owner', { config: config('one') })
        .expect(201);
      const { id, configSha } = created.body as { id: string; configSha: string };
      applicationId = id;
      application = `${fixture.environment}/applications/${id}`;
      server.adopt(id);
      first = await deploy();
      expect(await lines()).toEqual(['one released', 'one started']);
      await fixture
        .post(`${application}/config`, 'owner', {
          expectedConfigSha: configSha,
          config: config('two'),
        })
        .expect(200);
      await deploy();
      expect((await lines()).slice(2)).toEqual(['two released', 'two started']);
      // Back to the first release, which still finds what the second one wrote.
      await ends(
        await fixture.post(`${application}/deployments/${first}/rollback`, 'owner', {}).expect(201),
      );
      expect((await lines()).slice(4)).toEqual(['one started']);
    }, 240_000);

    it('gets a new password without losing a connection, then the old one is refused', async () => {
      const leaked = { user, password };
      const before = await replica();
      const since = new Date().toISOString();
      await fixture.post(`${path}/rotate-password`, 'owner', {}).expect(200);
      await becomes('running');
      expect((await fixture.get(path).expect(200)).body).toMatchObject({ rotationFailure: null });
      await readLogin();
      expect(user).not.toBe(leaked.user);
      expect(await replica()).not.toBe(before);
      expect(await query('SELECT session_user')).toEqual([user]);
      expect((await lines()).slice(5)).toEqual(['one started']);
      // Both ways of writing went on over the whole rotation, as fast as a loaded machine starts a
      // client. That no write failed is what their logs say below.
      const [gap] = await query(
        `SELECT max(gap) < interval '5 seconds' FROM (SELECT at - lag(at) OVER (PARTITION BY kind ORDER BY at) AS gap FROM ticks WHERE at > '${since}') gaps`,
      );
      expect(gap).toBe('t');
      // What both containers said meanwhile, once the new one's first line has arrived.
      const said = async (text: string) => {
        const period = `from=${encodeURIComponent(since)}&limit=500&text=${encodeURIComponent(text)}`;
        const answer = await fixture.get(`${application}/logs?${period}`, 'owner').expect(200);
        return (answer.body as { lines: { message: string }[] }).lines;
      };
      await until('its first line arrives', async () => (await said('connects to')).length > 0);
      await delay(3000);
      expect(await said('lost its connection')).toEqual([]);
      expect(await said('was refused a connection')).toEqual([]);
      const now = { user, password };
      ({ user, password } = leaked);
      expect((await sql('SELECT 1')).code).not.toBe(0);
      ({ user, password } = now);
    }, 240_000);

    it('keeps the old password while it cannot be deployed again, however often it is tried', async () => {
      const old = user;
      const before = await replica();
      const admin = new Client({ connectionString: fixture.databaseUrl });
      await admin.connect();
      try {
        const { rows } = await admin.query<{ facts: object }>('SELECT facts FROM nodes');
        // No room for a second container beside the one that serves.
        await admin.query(`UPDATE nodes SET facts = facts || '{"memory_bytes": 1}'`);
        for (let attempt = 0; attempt < 2; attempt++) {
          await fixture.post(`${path}/rotate-password`, 'owner', {}).expect(200);
          await becomes('running');
          expect((await fixture.get(path).expect(200)).body).toMatchObject({
            failure: null,
            rotationFailure: expect.stringMatching(
              /^The previous password still works.*: ledger \(.*not enough free memory/,
            ) as string,
          });
          expect(await replica()).toBe(before);
          expect(await query('SELECT session_user')).toEqual([old]);
          expect((await sql('SELECT 1')).code).toBe(0);
        }
        await admin.query('UPDATE nodes SET facts = $1', [rows[0].facts]);
      } finally {
        await admin.end();
      }
      await fixture.post(`${path}/rotate-password`, 'owner', {}).expect(200);
      await becomes('running');
      expect((await fixture.get(path).expect(200)).body).toMatchObject({ rotationFailure: null });
      await readLogin();
      expect(user).not.toBe(old);
      expect(await query('SELECT session_user')).toEqual([user]);
    }, 240_000);

    it('gets another at once after a leak, and runs again by itself', async () => {
      const leaked = user;
      await fixture.post(`${path}/rotate-password`, 'owner', { immediately: true }).expect(200);
      await becomes('running');
      await readLogin();
      expect(user).not.toBe(leaked);
      expect(await query('SELECT session_user')).toEqual([user]);
      expect(await sql("SELECT count(*) FROM pg_roles WHERE rolname = '" + leaked + "'")).toEqual({
        code: 0,
        out: '0',
      });
    }, 240_000);

    it('answers the same container again after a restart of the database', async () => {
      const before = await replica();
      await operate('restart', 'running');
      await query("INSERT INTO ledger VALUES (DEFAULT, 'after the restart')");
      expect((await lines()).at(-1)).toBe('after the restart');
      expect(await replica()).toBe(before);
    }, 180_000);

    it('is not deployed while the database is stopped', async () => {
      await operate('stop', 'stopped');
      const refused = await fixture.post(`${application}/deployments`, 'owner', {}).expect(409);
      expect(refused.body).toMatchObject({
        code: 'databases_not_running',
        detail: expect.stringMatching(/orders-db, which is stopped/) as string,
      });
      await operate('start', 'running');
    }, 180_000);

    it('shows the password in no log, answer, event or job', async () => {
      const read = async (path: string) =>
        JSON.stringify((await fixture.get(`${application}${path}`, 'owner').expect(200)).body);
      let output = '';
      await until('its output is in the control plane', async () => {
        // By its text: the writes refused while the database was stopped fill the newest lines.
        output = await read(`/logs?text=${encodeURIComponent('connects to')}`);
        return output.includes('connects to');
      });
      const admin = new Client({ connectionString: fixture.databaseUrl });
      await admin.connect();
      try {
        const stored: string[] = [];
        for (const table of [
          'shipkeep_jobs.job',
          'agent_actions',
          'audit_events',
          'releases',
          'deployments',
          'applications',
        ]) {
          const { rows } = await admin.query<{ text: string }>(
            `SELECT t::text AS text FROM ${table} t`,
          );
          stored.push(rows.map(({ text }) => text).join());
        }
        const texts = [
          output,
          await read(''),
          await read('/deployments'),
          await read('/releases'),
          await read(`/deployments/${first}`),
          await read(`/deployments/${first}/release-output`),
          server.log(),
          ...stored,
        ];
        for (const text of texts) {
          expect(text.length).toBeGreaterThan(2);
          expect(text).not.toContain(password);
          // As a binary column would show it.
          expect(text).not.toContain(Buffer.from(password).toString('hex'));
        }
      } finally {
        await admin.end();
      }
    }, 60_000);

    it('goes with its data once no application uses it, or stays whole', async () => {
      const confirmed = async () => {
        const answer = await fixture
          .post(`${fixture.root}/confirmations`, 'owner', {
            action: 'database.delete',
            target: database.id,
            name: 'orders-db',
          })
          .expect(201);
        return { confirmation: (answer.body as { token: string }).token };
      };
      const remove = async () => fixture.post(`${path}/delete`, 'owner', await confirmed());
      const refused = await remove();
      expect([refused.status, refused.body]).toMatchObject([
        409,
        { code: 'database_in_use', details: { applications: [{ name: 'ledger' }] } },
      ]);
      const stopped = await fixture.post(`${application}/stop`, 'owner', {}).expect(201);
      const { id } = stopped.body as { id: string };
      await until('the application is stopped', async () => {
        const read = await fixture.get(`${application}/deployments/${id}`, 'owner').expect(200);
        return (read.body as { state: string }).state === 'succeeded';
      });

      // Something on the server still mounts the volume: nothing is lost, and nothing looks it.
      const volume = `sk-vol-${database.id.slice(-12)}-data`;
      const holder = await server.docker.createContainer({
        Image: database.image.replace(/:[^@]+@/, '@'),
        HostConfig: { Binds: [`${volume}:/held`] },
      });
      try {
        expect((await remove()).status).toBe(202);
        await becomes('failed');
        expect((await fixture.get(path).expect(200)).body).toMatchObject({
          failure: expect.stringMatching(
            /^The data is still there\. .*still uses the volume/,
          ) as string,
        });
      } finally {
        await holder.remove({ force: true });
      }
      await operate('start', 'running');
      expect(await rows()).toMatchObject({
        code: 0,
        out: expect.stringMatching(/^kept/) as string,
      });

      expect((await remove()).status).toBe(202);
      await until('the database is gone', async () => {
        const { status, body } = await fixture.get(path);
        if (status === 200 && (body as { state: string }).state !== 'deleting')
          throw new Error(`it is still there: ${JSON.stringify(body)}`);
        return status === 404;
      });
      expect(await server.containers(database.id, DATABASE_OWNER)).toEqual([]);
      const { Volumes } = await server.docker.listVolumes({
        filters: { label: [`${DATABASE_OWNER}=${database.id}`] },
      });
      expect(Volumes).toEqual([]);
    }, 240_000);
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === 'string') throw new Error('no free port');
  return address.port;
}
