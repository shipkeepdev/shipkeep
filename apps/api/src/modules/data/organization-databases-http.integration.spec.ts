import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { databaseAllocationRow, databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

interface Listed {
  readonly items: readonly {
    readonly name: string;
    readonly address: string;
    readonly project: { readonly id: string; readonly name: string };
    readonly environment: { readonly id: string; readonly name: string };
    readonly backup: { readonly level: string };
  }[];
  readonly truncated: boolean;
}

/** Every database of an organization that the person asking may read (ADR 0038, section 6). */
describe('the databases of an organization over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  /** Where each database is, by its name. */
  const places: Record<string, { readonly projectId: string; readonly environmentId: string }> = {};
  const path = (place: { readonly projectId: string; readonly environmentId: string }) =>
    `${fixture.root}/projects/${place.projectId}/environments/${place.environmentId}/databases`;
  const names = (body: unknown) => (body as Listed).items.map(({ name }) => name);

  async function add(
    name: string,
    place: { readonly projectId: string; readonly environmentId: string },
  ): Promise<void> {
    const row = databaseRow({ organizationId: fixture.organizationId, ...place }, { name });
    await insertRow(admin, 'databases', row);
    await insertRow(admin, 'allocations', databaseAllocationRow(row, nodeId));
    await insertRow(admin, 'volumes', {
      id: uuidv7(),
      organization_id: fixture.organizationId,
      project_id: place.projectId,
      environment_id: place.environmentId,
      node_id: nodeId,
      database_id: row.id,
      name: 'data',
      docker_name: `sk-vol-${row.id.slice(-12)}-data`,
      size_bytes: 10 * 2 ** 30,
      created_at: new Date(),
      updated_at: new Date(),
    });
    places[name] = place;
  }

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await enrollTestNode(fixture, { facts: { hostname: 'edge-1' }, ready: false });
    const { projectId, environmentId, organizationId } = fixture;
    const [otherProject, staging, elsewhere] = [uuidv7(), uuidv7(), uuidv7()];
    await fixture.database.runTenant(organizationId, async () => {
      const { client } = fixture.database;
      await client.project.create({
        data: { id: otherProject, organizationId, name: 'Elsewhere', slug: 'elsewhere' },
      });
      await client.environment.createMany({
        data: [
          { id: staging, organizationId, projectId, name: 'staging' },
          { id: elsewhere, organizationId, projectId: otherProject, name: 'production' },
        ],
      });
    });
    await add('orders-db', { projectId, environmentId });
    await add('drafts-db', { projectId, environmentId: staging });
    await add('zz-db', { projectId: otherProject, environmentId: elsewhere });
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
  });

  it('lists those of every project, with where each is', async () => {
    const { body } = await fixture.get(`${fixture.root}/databases`, 'owner').expect(200);
    expect(names(body)).toEqual(['drafts-db', 'orders-db', 'zz-db']);
    expect((body as Listed).truncated).toBe(false);
    const { items } = body as Listed;
    expect(items[2]).toMatchObject({
      address: 'zz-db.production.elsewhere.internal',
      project: { id: places['zz-db'].projectId, name: 'Elsewhere' },
      environment: { id: places['zz-db'].environmentId, name: 'production' },
      backup: { level: 'never' },
    });
    // Each one as its own route gives it.
    const own = await fixture.get(path(places['zz-db']), 'owner').expect(200);
    expect(own.body).toMatchObject({ items: [{ name: 'zz-db' }] });
    expect({ items: [items[2]] }).toMatchObject(own.body as object);
  });

  it('gives each person exactly those whose environment they may read', async () => {
    for (const actor of [
      'admin',
      'member',
      'projectAdmin',
      'projectDeveloper',
      'projectViewer',
      'environmentAdmin',
      'environmentDeveloper',
      'environmentViewer',
      'restrictedAdmin',
    ] as const) {
      await fixture.prisma.identityThrottle.deleteMany();
      const readable: string[] = [];
      for (const [name, place] of Object.entries(places))
        if ((await fixture.get(path(place), actor)).status === 200) readable.push(name);
      const { body } = await fixture.get(`${fixture.root}/databases`, actor).expect(200);
      expect(names(body), actor).toEqual(readable.sort());
    }
    // The roles above do not all read the same ones: the comparison says something.
    const of = async (actor: 'member' | 'environmentViewer' | 'projectViewer') =>
      names((await fixture.get(`${fixture.root}/databases`, actor).expect(200)).body);
    expect(await of('member')).toEqual([]);
    expect(await of('environmentViewer')).toEqual(['orders-db']);
    expect(await of('projectViewer')).toEqual(['drafts-db', 'orders-db']);
  });

  it('shows nothing of another organization, and is not for API tokens', async () => {
    await fixture.get(`${fixture.root}/databases`, 'outsider').expect(404);
    const foreign = await fixture
      .get(`/api/v1/organizations/${fixture.foreignId}/databases`, 'owner')
      .expect(200);
    expect(foreign.body).toEqual({ items: [], truncated: false });
  });

  it('says when there are more than it lists', async () => {
    const { projectId, environmentId } = fixture;
    for (let i = 0; i < 198; i++)
      await add(`many-${String(i).padStart(3, '0')}`, { projectId, environmentId });
    const { body } = await fixture.get(`${fixture.root}/databases`, 'owner').expect(200);
    expect((body as Listed).items).toHaveLength(200);
    expect((body as Listed).truncated).toBe(true);
  });
});
