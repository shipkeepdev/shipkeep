import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import {
  DATABASE_LOGINS,
  DATABASE_STORE,
  type DatabaseLoginStore,
  type DatabaseStore,
} from './application/ports';

interface DatabaseBody {
  readonly id: string;
  readonly state: string;
  readonly address: string;
  readonly server: { readonly name: string };
}

/** The routes of managed databases (ADR 0038, M5.1d): who may use them, and what they refuse. */
describe('databases over HTTP with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const FACTS = {
    hostname: 'edge-1',
    architecture: 'amd64',
    cpu_count: 4,
    memory_bytes: 8 * 2 ** 30,
    disk_free_bytes: 100 * 2 ** 30,
  };

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });

  const databases = () => `${fixture.environment}/databases`;
  const create = (body: object, actor: 'owner' | 'environmentDeveloper' = 'owner') =>
    fixture.post(databases(), actor, { engine: 'postgresql', ...body });
  const settle = (id: string, state: string, failure: string | null = null) =>
    admin.query('UPDATE databases SET state = $2, failure = $3 WHERE id = $1', [
      id,
      state,
      failure,
    ]);

  it('refuses a database no server can run, and records nothing', async () => {
    const none = await create({ name: 'orders-db' }).expect(409);
    expect(none.body).toMatchObject({ code: 'database_not_placed' });
    await enrollTestNode(fixture, { name: 'edge-1', facts: FACTS });
    const large = await create({ name: 'orders-db', memoryBytes: 16 * 2 ** 30 }).expect(409);
    expect(large.body).toMatchObject({
      code: 'database_not_placed',
      detail: 'No server can run this database: edge-1 does not have enough free memory.',
      details: { servers: [{ name: 'edge-1', reason: 'memory' }] },
    });
    for (const [body, status] of [
      [{ name: 'orders-db', engine: 'cassandra' }, 400],
      // MongoDB needs a disk for its oplog too.
      [{ name: 'orders-db', engine: 'mongodb', diskBytes: 2 ** 30 }, 400],
      [{ name: 'orders-db', major: '12' }, 400],
      [{ name: 'orders-db', engine: 'mysql', major: '18' }, 400],
      // MySQL runs with 512 MiB at least, where the others take 256.
      [{ name: 'orders-db', engine: 'mysql', memoryBytes: 2 ** 28 }, 400],
      // Redis writes its data down more than once.
      [{ name: 'orders-db', engine: 'redis', diskBytes: 2 ** 30 }, 400],
      [{ name: 'Orders' }, 400],
      [{ name: 'orders-db', cpuMillis: 1 }, 400],
      [{ name: 'orders-db', password: 'mine' }, 400],
      [{ name: 'orders-db', serverId: fixture.organizationId }, 404],
    ] as const)
      await create(body).expect(status);
    expect((await admin.query('SELECT 1 FROM databases')).rowCount).toBe(0);
  });

  it('lists the engines it offers to whoever reads the environment', async () => {
    const path = `${fixture.environment}/database-engines`;
    const { body } = await fixture.get(path, 'environmentViewer').expect(200);
    const { items } = body as {
      items: { id: string; versions: { major: string; version: string }[] }[];
    };
    expect(items.map(({ id }) => id)).toEqual([
      'postgresql',
      'mysql',
      'mariadb',
      'redis',
      'mongodb',
    ]);
    expect(items[1]).toMatchObject({
      name: 'MySQL',
      license: 'GPL-2.0',
      port: 3306,
      minMemoryBytes: 2 ** 29,
      dataMemoryPercent: null,
      leastDiskPercent: null,
    });
    // It keeps its data in memory: a third of it, written down four times at most.
    expect(items[3]).toMatchObject({
      license: 'AGPL-3.0',
      port: 6379,
      minDiskBytes: 2 ** 30,
      dataMemoryPercent: 33,
      leastDiskPercent: 132,
    });
    for (const { versions } of items)
      for (const { major, version } of versions) expect(version.startsWith(`${major}.`)).toBe(true);
    await fixture.get(path, 'outsider').expect(404);
  });

  it('names the server to upgrade instead of asking an older agent', async () => {
    await admin.query(
      `UPDATE nodes SET facts = facts || '{"agent_version":"0.1.0-beta.3"}' WHERE name = 'edge-1'`,
    );
    const refused = await create({ name: 'orders-db' }).expect(409);
    expect(refused.body).toMatchObject({
      code: 'agent_upgrade_required',
      detail: expect.stringMatching(/agent of edge-1 is too old/) as string,
    });
    await admin.query(
      `UPDATE nodes SET facts = facts || '{"agent_version":"0.1.0"}' WHERE name = 'edge-1'`,
    );
  });

  it('creates one with an address for life, its login encrypted, and shows no password', async () => {
    const created = (await create({ name: 'orders-db' }).expect(201)).body as DatabaseBody;
    expect(created).toMatchObject({
      name: 'orders-db',
      engine: 'postgresql',
      major: '18',
      cpuMillis: 1000,
      memoryBytes: 2 ** 30,
      diskBytes: 10 * 2 ** 30,
      state: 'creating',
      failure: null,
      address: 'orders-db.production.project.internal',
      port: 5432,
      server: { name: 'edge-1' },
      container: { state: null },
      volume: {
        name: 'data',
        path: '/var/lib/postgresql',
        usedBytes: null,
        measuredAt: null,
        usage: null,
      },
      backup: { lastSucceededAt: null, underway: false, level: 'never', schedule: null },
    });
    const [login] = await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app.get<DatabaseLoginStore>(DATABASE_LOGINS).list({
        organizationId: fixture.organizationId,
        environmentId: fixture.environmentId,
        databaseId: created.id,
      }),
    );
    expect(login).toMatchObject({ name: 'app', retiredAt: null });
    expect(login.password.expose()).toMatch(/^[0-9A-Za-z]{43}$/);
    const read = await fixture.get(`${databases()}/${created.id}`, 'environmentViewer').expect(200);
    const listed = await fixture.get(databases(), 'environmentViewer').expect(200);
    expect((listed.body as { items: unknown[] }).items).toEqual([read.body]);
    // What its server measured, for everyone who reads the database.
    await admin.query(
      `UPDATE volumes SET used_bytes = $2, measured_at = '2026-12-19T10:00:00Z'
       WHERE database_id = $1`,
      [created.id, 9 * 2 ** 30],
    );
    const measured = await fixture
      .get(`${databases()}/${created.id}`, 'environmentViewer')
      .expect(200);
    expect(measured.body).toMatchObject({
      volume: { usedBytes: 9 * 2 ** 30, measuredAt: '2026-12-19T10:00:00.000Z', usage: 'high' },
    });
    const audit = await auditLog().findMany({ where: { targetId: created.id } });
    expect(audit.map((event) => [event.action, event.actorId])).toEqual([
      ['database.created', fixture.actors.owner.id],
    ]);
    for (const text of [JSON.stringify(read.body), JSON.stringify(audit)])
      expect(text).not.toContain(login.password.expose());
    // Its volume is on that server, and its environment keeps its name from now on.
    const { rows } = await admin.query('SELECT name, size_bytes, detached_at FROM volumes');
    expect(rows).toEqual([{ name: 'data', size_bytes: String(10 * 2 ** 30), detached_at: null }]);
    await fixture.post(`${fixture.environment}/settings`, 'owner', { name: 'renamed' }).expect(409);
  });

  it('refuses MongoDB a server on which it would not start, and says why', async () => {
    const refused = async () => {
      const { body } = await create({ name: 'docs-db', engine: 'mongodb' }).expect(409);
      const { code, details } = body as { code: string; details: { servers: unknown } };
      expect(code).toBe('database_not_placed');
      return details.servers;
    };
    const facts = (reported: object) =>
      admin.query('UPDATE nodes SET facts = facts || $1::jsonb', [reported]);
    const named = (reason: string) => [{ name: expect.any(String) as string, reason }];
    expect(await refused()).toEqual(named('processor'));
    await facts({ cpu_features: 'avx', kernel_version: '7.0.11-76070011-generic' });
    expect(await refused()).toEqual(named('kernel'));
    await facts({ kernel_version: '7.0.0-38-generic', kernel_upstream_version: '7.0.14' });
    const created = (await create({ name: 'docs-db', engine: 'mongodb' }).expect(201))
      .body as DatabaseBody;
    expect(created).toMatchObject({ major: '9.0', port: 27017, diskBytes: 10 * 2 ** 30 });
    await settle(created.id, 'deleting');
    await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.app.get<DatabaseStore>(DATABASE_STORE).delete(created.id, new Date()),
    );
  });

  it('draws a password for the administrator of Redis, which nothing shows', async () => {
    const created = (await create({ name: 'cache-db', engine: 'redis' }).expect(201))
      .body as DatabaseBody;
    expect(created).toMatchObject({
      engine: 'redis',
      major: '8.2',
      port: 6379,
      memoryBytes: 2 ** 30,
      dataMemoryBytes: Math.floor(0.33 * 2 ** 30),
    });
    const store = fixture.app.get<DatabaseStore>(DATABASE_STORE);
    const { environmentId } = fixture;
    const password = await fixture.database.runTenant(fixture.organizationId, () =>
      store.administrator({ id: created.id, environmentId }),
    );
    expect(password?.expose()).toMatch(/^[0-9A-Za-z]{43}$/);
    const { rows } = await admin.query<{ text: string; name: string }>(
      `SELECT name, encode(administrator_password_enc, 'escape') AS text FROM databases`,
    );
    expect(rows.filter(({ text }) => text).map(({ name }) => name)).toEqual(['cache-db']);
    const read = await fixture.get(`${databases()}/${created.id}`, 'owner').expect(200);
    const audit = await auditLog().findMany({ where: { targetId: created.id } });
    for (const text of [JSON.stringify([read.body, created, audit]), JSON.stringify(rows)])
      expect(text).not.toContain(password?.expose());
    // It opens for its own database alone.
    const [{ id: other }] = (
      await admin.query<{ id: string }>("SELECT id FROM databases WHERE name = 'orders-db'")
    ).rows;
    await fixture.database.runTenant(fixture.organizationId, async () => {
      expect(await store.administrator({ id: other, environmentId })).toBeUndefined();
    });
    await settle(created.id, 'deleting');
    await fixture.database.runTenant(fixture.organizationId, () =>
      store.delete(created.id, new Date()),
    );
  });

  it('refuses a name an application or a database of the environment has', async () => {
    await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'web',
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
        },
      })
      .expect(201);
    for (const name of ['web', 'orders-db']) {
      const refused = await create({ name }).expect(409);
      expect(refused.body).toMatchObject({ code: 'database_name_taken' });
    }
  });

  it('follows the rule of a deployment: developers on unprotected environments only', async () => {
    const [{ id }] = (
      (await fixture.get(databases()).expect(200)).body as { items: DatabaseBody[] }
    ).items;
    await settle(id, 'running');
    const stop = `${databases()}/${id}/stop`;
    // The environment is protected. A refusal says nothing of what exists.
    await create({ name: 'dev-db' }, 'environmentDeveloper').expect(404);
    for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const)
      await fixture.post(stop, actor, {}).expect(404);
    await fixture.get(databases(), 'outsider').expect(404);
    await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: 'production', protected: false })
      .expect(200);
    await fixture.post(stop, 'environmentViewer', {}).expect(404);
    await fixture.post(stop, 'environmentDeveloper', {}).expect(200);
    // Another environment's path does not reach it.
    const other = await fixture
      .post(`${fixture.project}/environments`, 'owner', { name: 'staging' })
      .expect(201);
    await fixture
      .get(`${fixture.project}/environments/${(other.body as { id: string }).id}/databases/${id}`)
      .expect(404);
  });

  it('starts, stops and restarts one at a time, each asked and audited', async () => {
    const [{ id }] = (
      (await fixture.get(databases()).expect(200)).body as { items: DatabaseBody[] }
    ).items;
    const ask = (operation: string) =>
      fixture.post(`${databases()}/${id}/${operation}`, 'owner', {});
    expect((await ask('start').expect(409)).body).toMatchObject({ code: 'database_busy' });
    await settle(id, 'stopped');
    expect((await ask('stop').expect(409)).body).toMatchObject({ code: 'database_stopped' });
    expect((await ask('start').expect(200)).body).toMatchObject({ state: 'starting' });
    await settle(id, 'running');
    // Asked twice at once, it restarts once.
    const both = await Promise.all([ask('restart'), ask('restart')]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
    await settle(id, 'failed', 'The server did not answer in time.');
    const failed = await fixture.get(`${databases()}/${id}`).expect(200);
    expect(failed.body).toMatchObject({ failure: 'The server did not answer in time.' });
    expect((await ask('start').expect(200)).body).toMatchObject({
      state: 'starting',
      failure: null,
    });
    const audit = await auditLog().findMany({
      where: { targetId: id, action: { endsWith: '_requested' } },
      orderBy: { id: 'asc' },
    });
    expect(audit.map((event) => [event.action, (event.metadata as { from: string }).from])).toEqual(
      [
        ['database.stop_requested', 'running'],
        ['database.start_requested', 'stopped'],
        ['database.restart_requested', 'running'],
        ['database.start_requested', 'failed'],
      ],
    );
  });

  it('proposes the newer image of its version, and applies it once asked', async () => {
    const [{ id }] = (
      (await fixture.get(databases()).expect(200)).body as { items: DatabaseBody[] }
    ).items;
    const path = `${databases()}/${id}`;
    await settle(id, 'running');
    const current = (await fixture.get(path).expect(200)).body as { image: string };
    expect(current).toMatchObject({ update: null, updateFailure: null });
    const none = await fixture.post(`${path}/update`, 'owner', {}).expect(409);
    expect(none.body).toMatchObject({ code: 'database_up_to_date' });

    const older = `postgres:18.1-trixie@sha256:${'a'.repeat(64)}`;
    await admin.query(
      "UPDATE databases SET image = $2, update_failure = 'It did not hold.' WHERE id = $1",
      [id, older],
    );
    const proposed = await fixture.get(path, 'environmentViewer').expect(200);
    expect(proposed.body).toMatchObject({
      image: older,
      update: { version: expect.stringMatching(/^18\.\d+$/) as string, image: current.image },
      updateFailure: 'It did not hold.',
    });
    await fixture.post(`${path}/update`, 'environmentViewer', {}).expect(404);
    const asked = await fixture.post(`${path}/update`, 'owner', {}).expect(200);
    expect(asked.body).toMatchObject({
      state: 'updating',
      image: current.image,
      update: null,
      updateFailure: null,
    });
    const audit = await auditLog().findMany({
      where: { targetId: id, action: 'database.update_requested' },
    });
    expect(audit.map(({ metadata }) => metadata)).toMatchObject([
      { fromImage: older, toImage: current.image },
    ]);
    expect((await fixture.post(`${path}/update`, 'owner', {}).expect(409)).body).toMatchObject({
      code: 'database_busy',
    });
    await admin.query(
      "UPDATE databases SET state = 'running', previous_image = NULL WHERE id = $1",
      [id],
    );
  });

  it('starts nothing new while the organization is suspended', async () => {
    const suspend = (reason: string | null) =>
      admin.query(
        `UPDATE organizations SET suspension_reason = $2::varchar,
           suspended_at = CASE WHEN $2::varchar IS NULL THEN NULL ELSE now() END WHERE id = $1`,
        [fixture.organizationId, reason],
      );
    await suspend('abuse');
    const refused = await create({ name: 'late-db' });
    await suspend(null);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'organization_suspended' });
  });

  it('asks nothing of a server that was removed', async () => {
    const [{ id }] = (
      (await fixture.get(databases()).expect(200)).body as { items: DatabaseBody[] }
    ).items;
    await settle(id, 'running');
    await admin.query("UPDATE nodes SET status = 'removed'");
    const refused = await fixture.post(`${databases()}/${id}/restart`, 'owner', {}).expect(409);
    expect(refused.body).toMatchObject({ code: 'database_server_removed' });
  });
});
