import { Client } from 'pg';

import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

/** What applications mean to databases and databases to applications (ADR 0038, M5.1e). */
describe('applications and databases over HTTP with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let database: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    await enrollTestNode(fixture, {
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
    database = ((await create('orders-db', 10).expect(201)).body as { id: string }).id;
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });

  const create = (name: string, gib: number) =>
    fixture.post(`${fixture.environment}/databases`, 'owner', {
      name,
      engine: 'postgresql',
      diskBytes: gib * 2 ** 30,
    });
  const becomes = (state: string) =>
    admin.query('UPDATE databases SET state = $2 WHERE id = $1', [database, state]);
  const applications = () => `${fixture.environment}/applications`;
  const config = (...databases: { ref: string; env: string }[]) => ({
    version: 1,
    name: 'reader',
    build: { type: 'image', image: 'nginx:alpine' },
    run: { port: 80 },
    databases,
  });

  it('refuses on save a variable that has a value already', async () => {
    const refused = await fixture
      .post(applications(), 'owner', {
        config: {
          ...config({ ref: 'orders-db', env: 'DATABASE_URL' }),
          secrets: ['DATABASE_URL'],
        },
      })
      .expect(400);
    expect(refused.body).toMatchObject({
      code: 'invalid_application_config',
      details: {
        issues: [{ path: '/databases/0/env', message: 'is already declared in secrets' }],
      },
    });
  });

  it('deploys an application only once the databases it refers to are there and run', async () => {
    // Saved like any reference: the database may be created later.
    const saved = await fixture
      .post(applications(), 'owner', {
        config: config(
          { ref: 'orders-db', env: 'DATABASE_URL' },
          { ref: 'absent-db', env: 'ABSENT_URL' },
        ),
      })
      .expect(201);
    const { id, configSha } = saved.body as { id: string; configSha: string };
    const deployments = `${applications()}/${id}/deployments`;
    const missing = await fixture.post(deployments, 'owner', {}).expect(409);
    expect(missing.body).toMatchObject({
      code: 'databases_missing',
      details: { missing: ['absent-db'] },
    });
    await fixture
      .post(`${applications()}/${id}/config`, 'owner', {
        expectedConfigSha: configSha,
        config: config({ ref: 'orders-db', env: 'DATABASE_URL' }),
      })
      .expect(200);
    for (const [state, words] of [
      ['creating', 'being created'],
      ['deleting', 'being deleted'],
      ['stopped', 'stopped'],
    ]) {
      await becomes(state);
      const refused = await fixture.post(deployments, 'owner', {}).expect(409);
      expect(refused.body).toMatchObject({
        code: 'databases_not_running',
        detail: `The configuration refers to orders-db, which is ${words}. Deploy once it runs.`,
      });
    }
    expect((await admin.query('SELECT 1 FROM deployments')).rowCount).toBe(0);
    await becomes('running');
    // However many databases the environment has, which its list does not all show.
    const others = await admin.query(
      `INSERT INTO databases
       SELECT (jsonb_populate_record(d, jsonb_build_object(
                'id', gen_random_uuid(), 'name', 'early-' || n))).*
       FROM databases d, generate_series(1, 200) n WHERE d.id = $1`,
      [database],
    );
    expect(others.rowCount).toBe(200);
    await fixture.post(deployments, 'owner', {}).expect(201);
  });

  it('places no database where the volumes of applications were promised the room', async () => {
    // Of the 100 GiB free, 10 are promised to the first database, and 80 to this volume.
    const promised = await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, application_id,
                            node_id, name, docker_name, size_bytes, created_at, updated_at)
       SELECT gen_random_uuid(), a.organization_id, a.project_id, a.environment_id, a.id,
              n.id, 'files', 'sk-vol-promised', $1, now(), now()
       FROM applications a, nodes n WHERE a.name = 'reader' AND n.name = 'edge-1'`,
      [80 * 2 ** 30],
    );
    expect(promised.rowCount).toBe(1);
    const refused = await create('large-db', 8).expect(409);
    expect(refused.body).toMatchObject({
      code: 'database_not_placed',
      detail: expect.stringMatching(/: edge-1 does not have enough disk space/) as string,
    });
    // 10 are left: 7, 1 for what its container writes and 2 of margin.
    await create('small-db', 7).expect(201);
    await create('other-db', 1).expect(409);
  });
});
