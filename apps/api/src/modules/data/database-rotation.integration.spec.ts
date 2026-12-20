import { create } from '@bufbuild/protobuf';
import { type ActionRequest, ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { storedTarget } from '../../testing/backed-up-database';
import { insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';

import { DatabaseRuns } from './application/database-runs';
import { DATABASE_LOGINS, type DatabaseLoginStore, type LoginTarget } from './application/ports';

/** The rotation of a password (ADR 0038, M5.1f) against PostgreSQL, its agent played here. */
describe('the rotation of a database password with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let path: string;
  let login: LoginTarget;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await enrollTestNode(fixture, {
      name: 'edge-1',
      facts: {
        hostname: 'edge-1',
        architecture: 'amd64',
        cpu_count: 4,
        memory_bytes: 8 * 2 ** 30,
        disk_free_bytes: 100 * 2 ** 30,
        agent_version: '0.1.0',
      },
    });
    const created = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'orders-db',
        engine: 'postgresql',
      })
      .expect(201);
    const { id } = created.body as { id: string };
    path = `${fixture.environment}/databases/${id}`;
    login = {
      organizationId: fixture.organizationId,
      environmentId: fixture.environmentId,
      databaseId: id,
    };
    await agent();
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });

  const run = () =>
    fixture.app.get(DatabaseRuns).run(fixture.organizationId, login.databaseId, () => new Date());
  /** Answers what the server is asked until the run waits for something else, or ends. */
  async function agent(
    refuse: (action: ActionRequest['action']) => string | undefined = () => undefined,
  ): Promise<{ outcome: 'wait' | 'done'; sets: string[][] }> {
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    const sets: string[][] = [];
    for (;;) {
      const outcome = await run();
      const asked = await fixture.app.get(AgentActions).deliverable(identity, new Set());
      if (outcome === 'done' || !asked.length) return { outcome, sets };
      for (const { actionId, action } of asked) {
        if (action.case === 'configureDatabase') sets.push(action.value.logins.map((l) => l.name));
        const error = refuse(action);
        await fixture.app.get(AgentActions).record(
          identity,
          create(ActionUpdateSchema, {
            actionId,
            state: error ? OperationState.FAILED : OperationState.SUCCEEDED,
            ...(error ? { error } : {}),
          }),
        );
      }
    }
  }
  const logins = () =>
    fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app.get<DatabaseLoginStore>(DATABASE_LOGINS).list(login),
    );
  const rotate = (body: object = {}) => fixture.post(`${path}/rotate-password`, 'owner', body);
  const read = async () => (await fixture.get(path).expect(200)).body as Record<string, unknown>;

  /** An application that serves, with one replica placed on the server. */
  async function application(name: string, ref = 'orders-db'): Promise<string> {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name,
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
          ...(ref ? { databases: [{ ref, env: 'DATABASE_URL' }] } : {}),
        },
      })
      .expect(201);
    const { id } = created.body as { id: string };
    const deployed = await fixture
      .post(`${fixture.environment}/applications/${id}/deployments`, 'owner', {})
      .expect(201);
    const { release, deployment } = deployed.body as Record<
      'release' | 'deployment',
      { id: string }
    >;
    await admin.query('UPDATE releases SET image_digest = $2 WHERE id = $1', [
      release.id,
      `sha256:${'d'.repeat(64)}`,
    ]);
    await ends(id, deployment.id, release.id);
    return id;
  }
  /** What the pipeline does when a deployment succeeds: its replica replaces the others. */
  async function ends(applicationId: string, deploymentId: string, releaseId: string) {
    const now = new Date();
    await admin.query(
      "UPDATE allocations SET state = 'stopped' WHERE application_id = $1 AND state = 'placed'",
      [applicationId],
    );
    await insertRow(admin, 'allocations', {
      id: uuidv7(),
      organization_id: fixture.organizationId,
      application_id: applicationId,
      release_id: releaseId,
      node_id: nodeId,
      replica: 0,
      container: `sk-${releaseId.slice(-12)}-0`,
      port: 80,
      cpu_millis: 100,
      memory_bytes: 2 ** 20,
      state: 'placed',
      created_at: now,
      updated_at: now,
    });
    await admin.query(
      "UPDATE deployments SET state = 'succeeded', finished_at = now() WHERE id = $1",
      [deploymentId],
    );
  }
  const asked = async () =>
    (
      await admin.query<{ id: string; application_id: string; release_id: string; number: number }>(
        `SELECT d.id, d.application_id, d.release_id, r.number FROM deployments d
         JOIN releases r ON r.id = d.release_id
         WHERE d.trigger = 'rotation' AND d.state = 'queued' ORDER BY d.id`,
      )
    ).rows;

  it('is the engine and the database alone when no application uses it', async () => {
    const [first] = await logins();
    expect((await rotate().expect(200)).body).toMatchObject({ state: 'rotating' });
    expect((await rotate().expect(409)).body).toMatchObject({ code: 'database_busy' });
    // Both are accepted, then the new one alone.
    expect(await agent()).toEqual({ outcome: 'done', sets: [['app_2', 'app'], ['app_2']] });
    const after = await logins();
    expect(after).toMatchObject([{ name: 'app_2', retiredAt: null }]);
    expect(after[0].password.expose()).not.toBe(first.password.expose());
    expect(await read()).toMatchObject({ state: 'running', rotationFailure: null });
  });

  it('deploys what serves again, and removes the old password once no container has it', async () => {
    const web = await application('web');
    await application('static', '');
    await rotate().expect(200);
    expect(await agent()).toEqual({ outcome: 'wait', sets: [['app', 'app_2']] });
    const [deployment, ...others] = await asked();
    expect(others).toEqual([]);
    // A copy of the release that serves, not the configuration saved since.
    expect(deployment).toMatchObject({ application_id: web, number: 2 });
    expect((await logins()).map(({ name, retiredAt }) => [name, retiredAt === null])).toEqual([
      ['app', true],
      ['app_2', false],
    ]);
    // Another deployment refers to a database that runs all along.
    expect((await read())['state']).toBe('rotating');
    expect((await agent()).sets).toEqual([]);
    await ends(web, deployment.id, deployment.release_id);
    expect(await agent()).toEqual({ outcome: 'done', sets: [['app']] });
    expect(await logins()).toHaveLength(1);
  });

  it('keeps the old password for an application it cannot deploy, then goes on from there', async () => {
    await rotate().expect(200);
    await agent();
    const [deployment] = await asked();
    await admin.query(
      "UPDATE deployments SET state = 'failed', error = 'It is not healthy.', finished_at = now() WHERE id = $1",
      [deployment.id],
    );
    expect(await agent()).toEqual({ outcome: 'done', sets: [] });
    expect(await read()).toMatchObject({
      state: 'running',
      failure: null,
      rotationFailure:
        'The previous password still works, since these applications use it: web (It is not healthy.). Deploy them, then rotate again to remove it.',
      rotationProblem: {
        code: 'applications_left',
        applications: [{ name: 'web', reason: 'deployment_failed' }],
        detail: null,
      },
    });
    const before = await logins();
    expect(before.map(({ name }) => name)).toEqual(['app_2', 'app']);

    // The next one makes no third password.
    await rotate().expect(200);
    expect((await agent()).sets).toEqual([['app_2', 'app']]);
    const [again] = await asked();
    await ends(again.application_id, again.id, again.release_id);
    expect(await agent()).toEqual({ outcome: 'done', sets: [['app_2']] });
    expect((await logins())[0].password.expose()).toBe(before[0].password.expose());
    expect(await read()).toMatchObject({ rotationFailure: null, rotationProblem: null });
  });

  it('says why an application in maintenance keeps the old password', async () => {
    const maintenance = (change: string | null) =>
      admin.query(
        `UPDATE deployments SET plan_maintenance = $1 WHERE id = (
           SELECT d.id FROM deployments d JOIN applications a ON a.id = d.application_id
           WHERE a.name = 'web' AND d.state = 'succeeded' ORDER BY d.finished_at DESC LIMIT 1)`,
        [change],
      );
    await maintenance('enter');
    await rotate().expect(200);
    expect((await agent()).outcome).toBe('done');
    expect(await read()).toMatchObject({
      rotationFailure: expect.stringMatching(/: web \(The application is in maintenance/) as string,
      rotationProblem: {
        code: 'applications_left',
        applications: [{ name: 'web', reason: 'maintenance' }],
      },
    });
    expect(await asked()).toEqual([]);
    await maintenance(null);
    await rotate().expect(200);
    await agent();
    const [deployment] = await asked();
    await ends(deployment.application_id, deployment.id, deployment.release_id);
    expect((await agent()).outcome).toBe('done');
    expect(await logins()).toHaveLength(1);
  });

  it('gives nobody a password the engine refused', async () => {
    const [before] = await logins();
    await rotate().expect(200);
    await agent(() => 'the database does not exist in its container');
    const after = await logins();
    expect(after).toHaveLength(1);
    expect(after[0].password.expose()).toBe(before.password.expose());
    expect((await read())['rotationFailure']).toMatch(/^The new password was not set/);
    expect(await asked()).toEqual([]);
  });

  it('after a leak, has the engine refuse the old password before any deployment', async () => {
    await rotate({ immediately: 'yes' }).expect(400);
    const [{ name: leaked }] = await logins();
    const next = leaked === 'app' ? 'app_2' : 'app';
    await rotate({ immediately: true }).expect(200);
    expect(await agent()).toEqual({ outcome: 'wait', sets: [[next]] });
    expect(await logins()).toMatchObject([{ name: next, retiredAt: null }]);
    const [deployment] = await asked();
    await ends(deployment.application_id, deployment.id, deployment.release_id);
    expect(await agent()).toEqual({ outcome: 'done', sets: [] });
  });

  it('cuts during an ordinary rotation, once its server has done what that one asked', async () => {
    const [{ name: leaked }] = await logins();
    const given = leaked === 'app' ? 'app_2' : 'app';
    await rotate().expect(200);
    expect(await run()).toBe('wait');
    const [{ password: never }] = await logins();
    expect(await read()).toMatchObject({ state: 'rotating', rotationImmediate: false });
    expect((await rotate({ immediately: true }).expect(200)).body).toMatchObject({
      state: 'rotating',
      rotationImmediate: true,
    });
    // One leak, one cut: what comes after it did not leak.
    for (const body of [{}, { immediately: true }])
      expect((await rotate(body).expect(409)).body).toMatchObject({ code: 'database_busy' });

    // The engine was asked to take both. Asked to cut meanwhile, it might do that one last.
    expect(await run()).toBe('wait');
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    expect(await fixture.app.get(AgentActions).deliverable(identity, new Set())).toHaveLength(1);
    expect(await agent()).toEqual({ outcome: 'wait', sets: [[given, leaked], ['app_3']] });
    const after = await logins();
    expect(after).toMatchObject([{ name: 'app_3', retiredAt: null }]);
    expect(after[0].password.expose()).not.toBe(never.expose());
    const [deployment] = await asked();
    await ends(deployment.application_id, deployment.id, deployment.release_id);
    expect(await agent()).toEqual({ outcome: 'done', sets: [] });
    expect(await read()).toMatchObject({ state: 'running', rotationFailure: null });
  });

  it('cuts after the applications were asked to take the new password, which leaked too', async () => {
    await rotate().expect(200);
    await agent();
    expect(await logins()).toHaveLength(2);
    const [first] = await asked();
    const placed = new Date();
    await rotate({ immediately: true }).expect(200);
    // Both passwords go, and the deployment under way ends before another one starts.
    expect(await agent()).toEqual({ outcome: 'wait', sets: [['app_2']] });
    expect(await logins()).toHaveLength(1);
    expect(await asked()).toEqual([first]);
    // Its containers were made with the password of before the cut.
    await ends(first.application_id, first.id, first.release_id);
    await admin.query('UPDATE allocations SET created_at = $1 WHERE release_id = $2', [
      placed,
      first.release_id,
    ]);
    expect((await agent()).sets).toEqual([]);
    const [again] = await asked();
    expect(again.id).not.toBe(first.id);
    await ends(again.application_id, again.id, again.release_id);
    expect(await agent()).toEqual({ outcome: 'done', sets: [] });
  });

  it('is audited without a password', async () => {
    const events = await auditLog().findMany({
      where: { targetId: login.databaseId, action: { contains: 'rotat' } },
      orderBy: { id: 'asc' },
    });
    expect(events.map(({ action }) => action)).toEqual(
      [
        'rotated',
        'rotated',
        'rotation_incomplete',
        'rotated',
        'rotation_incomplete',
        'rotated',
        'rotation_incomplete',
        'rotated',
      ]
        .flatMap((end) => ['rotate_requested', end])
        .concat(
          // One cut each: both rotations it took the place of were asked, and it alone ended.
          ['rotate_requested', 'rotate_requested', 'rotated'],
          ['rotate_requested', 'rotate_requested', 'rotated'],
        )
        .map((action) => `database.${action}`),
    );
    const everything = JSON.stringify(await auditLog().findMany());
    for (const { password } of await logins()) expect(everything).not.toContain(password.expose());
  });

  it('gives MySQL, MariaDB and Redis a second password for the same login', async () => {
    for (const engine of ['mysql', 'mariadb', 'redis']) {
      const created = await fixture
        .post(`${fixture.environment}/databases`, 'owner', {
          name: `shop-${engine}`,
          engine,
          cpuMillis: 100,
          memoryBytes: 2 ** 29,
        })
        .expect(201);
      const { id, port } = created.body as { id: string; port: number };
      expect(port).toBe(engine === 'redis' ? 6379 : 3306);
      path = `${fixture.environment}/databases/${id}`;
      login = { ...login, databaseId: id };
      const administrators = new Set<string>();
      const seen = (action: Parameters<NonNullable<Parameters<typeof agent>[0]>>[0]) => {
        if (action.case === 'configureDatabase')
          administrators.add(action.value.administratorPassword);
        return undefined;
      };
      expect(await agent(seen)).toEqual({ outcome: 'done', sets: [['app']] });
      const [old] = await logins();

      await rotate().expect(200);
      const passwords: string[][] = [];
      const watching = await agent((action) => {
        if (action.case === 'configureDatabase')
          passwords.push(action.value.logins.map(({ password }) => password));
        seen(action);
        return undefined;
      });
      expect(watching).toEqual({ outcome: 'done', sets: [['app', 'app'], ['app']] });
      const [now] = await logins();
      // The new one first, as the engine makes it the login's own, then the new one alone.
      expect(passwords).toEqual([
        [now.password.expose(), old.password.expose()],
        [now.password.expose()],
      ]);
      await rotate({ immediately: true }).expect(200);
      expect(await agent(seen)).toEqual({ outcome: 'done', sets: [['app']] });
      expect((await logins())[0].password.expose()).not.toBe(now.password.expose());
      // Every set carries the same administrator's password, which no rotation changes.
      const [administrator, ...others] = administrators;
      expect(others).toEqual([]);
      expect(administrator).toMatch(engine === 'redis' ? /^[0-9A-Za-z]{43}$/ : /^$/);
    }
  });

  it('waits for the end of a backup of MongoDB, and gives it up after a leak', async () => {
    await admin.query('UPDATE nodes SET facts = facts || $1::jsonb', [
      { cpu_features: 'avx', kernel_version: '6.8.0-51-generic' },
    ]);
    await storedTarget(fixture);
    const created = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'shop-mongodb',
        engine: 'mongodb',
        cpuMillis: 100,
      })
      .expect(201);
    expect(created.body).toMatchObject({ port: 27017, memoryBytes: 2 ** 30, rotationWaits: false });
    const { id } = created.body as { id: string };
    path = `${fixture.environment}/databases/${id}`;
    login = { ...login, databaseId: id };
    expect(await agent()).toEqual({ outcome: 'done', sets: [['app']] });
    const backup = async () =>
      ((await fixture.post(`${path}/backups`, 'owner', {}).expect(201)).body as { id: string }).id;
    const ended = (one: string) =>
      admin.query(
        "UPDATE backups SET state = 'failed', failure = 'backup_failed', ended_at = now() WHERE id = $1",
        [one],
      );

    const first = await backup();
    expect((await rotate().expect(200)).body).toMatchObject({
      state: 'rotating',
      rotationWaits: true,
    });
    // However long it lasts.
    await admin.query(
      "UPDATE databases SET operation_at = now() - interval '5 hours' WHERE id = $1",
      [id],
    );
    expect(await agent()).toEqual({ outcome: 'wait', sets: [] });
    await ended(first);
    expect(await agent()).toEqual({ outcome: 'done', sets: [['app_2', 'app'], ['app_2']] });
    expect(await read()).toMatchObject({ state: 'running', rotationWaits: false });

    const second = await backup();
    const given = async () =>
      (
        await admin.query<{ at: Date | null }>(
          'SELECT cancelled_at AS at FROM backups WHERE id = $1',
          [second],
        )
      ).rows[0].at;
    expect((await rotate({ immediately: true }).expect(200)).body).toMatchObject({
      rotationWaits: true,
    });
    expect(await given()).toBeNull();
    expect(await agent()).toEqual({ outcome: 'wait', sets: [] });
    const at = await given();
    expect(at).not.toBeNull();
    // Once, and the old password works until its server has stopped.
    expect(await agent()).toEqual({ outcome: 'wait', sets: [] });
    expect(await given()).toEqual(at);
    const events = await auditLog().findMany({
      where: { action: 'database.backup_cancel_requested' },
    });
    expect(events).toHaveLength(1);
    await ended(second);
    expect(await agent()).toEqual({ outcome: 'done', sets: [['app']] });
    expect(await logins()).toHaveLength(1);
  });
});
