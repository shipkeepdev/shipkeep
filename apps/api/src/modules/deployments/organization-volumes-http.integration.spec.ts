import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

const GIB = 2 ** 30;

interface Listed {
  readonly items: readonly { readonly name: string; readonly usage: string | null }[];
  readonly truncated: boolean;
}

/** ADR 0038, M5.0d: what the pages of the servers and the Overview know of volumes. */
describe('the volumes of an organization over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let otherNode: string;
  let applicationId: string;
  let databaseId: string;
  const names = (body: unknown) => (body as Listed).items.map(({ name }) => name);

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const enroll = (hostname: string) =>
      enrollTestNode(fixture, { facts: { hostname }, ready: false });
    nodeId = await enroll('edge-1.example.com');
    otherNode = await enroll('edge-2.example.com');
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'files',
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
        },
      })
      .expect(201);
    applicationId = (application.body as { id: string }).id;
    await volume('uploads', { node: nodeId, used: 6 * GIB, application: applicationId });
    await volume('cache', { node: nodeId, used: GIB, application: applicationId });
    await volume('fresh', { node: nodeId, used: null, application: applicationId });
    // Its application is deleted, and nothing writes there any more.
    await volume('orphan', { node: nodeId, used: 5 * GIB });
    await volume('mail', { node: otherNode, used: 4 * GIB, application: applicationId });
    const database = databaseRow(fixture, { name: 'orders' });
    databaseId = database.id;
    await insertRow(admin, 'databases', database);
    await volume('data', { node: nodeId, used: 2 * GIB, database: databaseId });
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  async function volume(
    name: string,
    {
      node,
      used,
      application,
      database,
    }: { node: string; used: number | null; application?: string; database?: string },
  ): Promise<void> {
    const id = uuidv7();
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, node_id,
         application_id, name, docker_name, size_bytes, used_bytes, measured_at, detached_at,
         created_at, updated_at, database_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
         CASE WHEN $10::bigint IS NULL THEN NULL ELSE '2026-12-19T10:00:00Z'::timestamptz END,
         CASE WHEN coalesce($6::uuid, $11::uuid) IS NULL THEN '2026-12-18T10:00:00Z'::timestamptz END,
         now(), now(), $11)`,
      [
        id,
        fixture.organizationId,
        fixture.projectId,
        fixture.environmentId,
        node,
        application ?? null,
        name,
        `sk-vol-${id.slice(-12)}-${name}`,
        5 * GIB,
        used,
        database ?? null,
      ],
    );
  }

  it('lists those of a server, the fullest first, with what each belongs to', async () => {
    const { body } = await fixture
      .get(`${fixture.root}/volumes?nodeId=${nodeId}`, 'admin')
      .expect(200);
    expect(names(body)).toEqual(['uploads', 'orphan', 'data', 'cache', 'fresh']);
    const [uploads, orphan, data, , fresh] = (body as Listed).items;
    expect(uploads).toEqual({
      id: expect.any(String) as string,
      name: 'uploads',
      nodeId,
      nodeName: 'edge-1',
      sizeBytes: 5 * GIB,
      usedBytes: 6 * GIB,
      measuredAt: '2026-12-19T10:00:00.000Z',
      usage: 'over',
      detachedAt: null,
      serverRemoved: false,
      removal: null,
      application: { id: applicationId, name: 'files' },
      database: null,
      project: { id: fixture.projectId, name: expect.any(String) as string },
      environment: { id: fixture.environmentId, name: expect.any(String) as string },
      backup: { lastSucceededAt: null, underway: false, level: 'never', schedule: null },
      restore: null,
    });
    expect(orphan).toMatchObject({
      application: null,
      database: null,
      detachedAt: '2026-12-18T10:00:00.000Z',
    });
    expect(data).toMatchObject({
      application: null,
      database: { id: databaseId, name: 'orders' },
      detachedAt: null,
    });
    expect(fresh).toMatchObject({ usedBytes: null, measuredAt: null, usage: null });
    expect((body as Listed).truncated).toBe(false);
  });

  it('lists those to warn about in the whole organization', async () => {
    const { body } = await fixture.get(`${fixture.root}/volumes?usage=high`, 'owner').expect(200);
    expect((body as Listed).items.map(({ name, usage }) => [name, usage])).toEqual([
      ['uploads', 'over'],
      ['mail', 'high'],
    ]);
    await fixture.prisma.identityThrottle.deleteMany();
    // A removed server takes its data with it: nobody can act on it any more.
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [otherNode]);
    const after = await fixture.get(`${fixture.root}/volumes?usage=high`, 'owner').expect(200);
    expect(names(after.body)).toEqual(['uploads']);
  });

  it('tells an application’s own readers what its volumes hold', async () => {
    const { body } = await fixture
      .get(`${fixture.environment}/applications/${applicationId}/volumes`, 'environmentViewer')
      .expect(200);
    expect(body).toMatchObject({
      items: [
        { name: 'cache', sizeBytes: 5 * GIB, usedBytes: GIB, usage: 'ok' },
        { name: 'fresh', usedBytes: null, measuredAt: null, usage: null },
        { name: 'mail', usage: 'high' },
        { name: 'uploads', usedBytes: 6 * GIB, usage: 'over' },
      ],
    });
  });

  it('lists every volume of one server, which its removal has to name', async () => {
    const full = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-3.example.com' },
      ready: false,
    });
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, node_id, name,
         docker_name, size_bytes, detached_at, created_at, updated_at)
       SELECT ('0190f5a8-7b1c-7e2d-8f3a-' || lpad(n::text, 12, '0'))::uuid, $1, $2, $3, $4,
         'vol-' || n, 'sk-vol-many-' || n, $5, now(), now(), now()
       FROM generate_series(1, 201) AS n`,
      [fixture.organizationId, fixture.projectId, fixture.environmentId, full, GIB],
    );
    await fixture.prisma.identityThrottle.deleteMany();
    const ofServer = await fixture
      .get(`${fixture.root}/volumes?nodeId=${full}`, 'owner')
      .expect(200);
    expect((ofServer.body as Listed).items).toHaveLength(201);
    expect((ofServer.body as Listed).truncated).toBe(false);
    // The whole organization's, and an environment's, are read by people: 200 of them.
    for (const path of [`${fixture.root}/volumes`, `${fixture.environment}/volumes`]) {
      const { body } = await fixture.get(path, 'owner').expect(200);
      expect((body as Listed).items).toHaveLength(200);
      expect((body as Listed).truncated).toBe(true);
    }
  });

  it('answers 404 to those who do not manage servers, and shows no other organization', async () => {
    for (const actor of ['member', 'projectAdmin', 'environmentViewer', 'outsider'] as const) {
      await fixture.prisma.identityThrottle.deleteMany();
      await fixture.get(`${fixture.root}/volumes`, actor).expect(404);
    }
    await fixture.prisma.identityThrottle.deleteMany();
    const foreign = await fixture
      .get(`/api/v1/organizations/${fixture.foreignId}/volumes?nodeId=${nodeId}`, 'owner')
      .expect(200);
    expect(foreign.body).toEqual({ items: [], truncated: false });
    await fixture.get(`${fixture.root}/volumes?nodeId=edge-1`, 'owner').expect(400);
    await fixture.get(`${fixture.root}/volumes?usage=all`, 'owner').expect(400);
  });
});
