import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import {
  backupRow,
  backupScheduleRow,
  insertRow,
  volumeBackup,
  volumeRow,
} from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

const HOUR = 3_600_000;

interface Place {
  readonly projectId: string;
  readonly environmentId: string;
}
interface Listed {
  readonly items: readonly {
    readonly name: string;
    readonly backup: { readonly level: string; readonly lastSucceededAt: string | null };
  }[];
  readonly truncated: boolean;
}

/** The volumes that the applications of an organization mount, and how their backups stand. */
describe('the volumes of the applications of an organization over HTTP (ADR 0038)', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  /** Where each volume is, by its name. */
  const places: Record<string, Place> = {};
  const url = () => `${fixture.root}/application-volumes`;
  const path = (place: Place) =>
    `${fixture.root}/projects/${place.projectId}/environments/${place.environmentId}/volumes`;
  const names = (body: unknown) => (body as Listed).items.map(({ name }) => name);

  async function application(place: Place, name: string): Promise<string> {
    const { body } = await fixture
      .post(
        `${fixture.root}/projects/${place.projectId}/environments/${place.environmentId}/applications`,
        'owner',
        {
          config: {
            version: 1,
            name,
            build: { type: 'image', image: 'nginx:alpine' },
            run: { port: 80 },
          },
        },
      )
      .expect(201);
    return (body as { id: string }).id;
  }

  /** `backedUp`: how many hours ago, null for never. `daily`: it has a schedule, set a week ago. */
  async function add(
    name: string,
    place: Place,
    applicationId: string | null,
    { backedUp, daily }: { backedUp: number | null; daily: boolean },
  ): Promise<void> {
    const scope = { organizationId: fixture.organizationId, ...place };
    const row = volumeRow(scope, nodeId, {
      name,
      docker_name: `sk-vol-${uuidv7().slice(-12)}-${name}`,
      application_id: applicationId,
      detached_at: applicationId ? null : new Date(),
    });
    await insertRow(admin, 'volumes', row);
    if (backedUp !== null) {
      const at = new Date(Date.now() - backedUp * HOUR);
      await insertRow(
        admin,
        'backups',
        backupRow(row, {
          ...volumeBackup(row),
          created_at: at,
          updated_at: at,
          ended_at: at,
        }),
      );
    }
    if (daily)
      await insertRow(
        admin,
        'backup_schedules',
        backupScheduleRow(row, {
          database_id: null,
          volume_id: row.id,
          set_at: new Date(Date.now() - 7 * 24 * HOUR),
        }),
      );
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
    const own = { projectId, environmentId };
    const away = { projectId: otherProject, environmentId: elsewhere };
    const files = await application(own, 'files');
    await add('uploads', own, files, { backedUp: 2, daily: true });
    await add('cache', own, files, { backedUp: null, daily: false });
    const drafts = { projectId, environmentId: staging };
    await add('drafts', drafts, await application(drafts, 'cms'), { backedUp: 80, daily: true });
    await add('media', away, await application(away, 'shop'), { backedUp: null, daily: true });
    // Nothing mounts it: nothing is written there any more.
    await add('left', own, null, { backedUp: 300, daily: false });
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
  });

  it('lists those that applications mount, the late ones first, with how their backups stand', async () => {
    const { body } = await fixture.get(url(), 'owner').expect(200);
    expect((body as Listed).items.map(({ name, backup }) => [name, backup.level])).toEqual([
      ['media', 'late'],
      ['drafts', 'late'],
      ['cache', 'never'],
      ['uploads', 'current'],
    ]);
    expect((body as Listed).truncated).toBe(false);
    expect((body as Listed).items[0]).toMatchObject({
      application: { name: 'shop' },
      database: null,
      project: { id: places['media'].projectId, name: 'Elsewhere' },
      environment: { id: places['media'].environmentId, name: 'production' },
      detachedAt: null,
      backup: { lastSucceededAt: null, underway: false, schedule: { cron: '0 3 * * *' } },
    });
    // Each one as its own route gives it.
    const own = await fixture.get(path(places['drafts']), 'owner').expect(200);
    expect((own.body as Listed).items).toEqual([(body as Listed).items[1]]);
  });

  it('gives each person exactly those whose environment they may read', async () => {
    const mounted = ['media', 'drafts', 'cache', 'uploads'];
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
      for (const name of mounted)
        if ((await fixture.get(path(places[name]), actor)).status === 200) readable.push(name);
      const { body } = await fixture.get(url(), actor).expect(200);
      expect(names(body), actor).toEqual(readable);
    }
    // The roles above do not all read the same ones: the comparison says something.
    const of = async (actor: 'member' | 'environmentViewer' | 'projectViewer') =>
      names((await fixture.get(url(), actor).expect(200)).body);
    expect(await of('member')).toEqual([]);
    expect(await of('environmentViewer')).toEqual(['cache', 'uploads']);
    expect(await of('projectViewer')).toEqual(['drafts', 'cache', 'uploads']);
  });

  it('shows nothing of another organization, and is not for API tokens', async () => {
    await fixture.get(url(), 'outsider').expect(404);
    const foreign = await fixture
      .get(`/api/v1/organizations/${fixture.foreignId}/application-volumes`, 'owner')
      .expect(200);
    expect(foreign.body).toEqual({ items: [], truncated: false });
  });

  it('never leaves out a late one for those that are not', async () => {
    const { projectId, environmentId, organizationId } = fixture;
    const applicationId = await application({ projectId, environmentId }, 'many');
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, node_id, application_id,
         name, docker_name, size_bytes, created_at, updated_at)
       SELECT ('0190f5a8-7b1c-7e2d-8f3a-' || lpad(n::text, 12, '0'))::uuid, $1, $2, $3, $4, $5,
         'a-' || n, 'sk-vol-many-' || n, 1, now(), now()
       FROM generate_series(1, 200) AS n`,
      [organizationId, projectId, environmentId, nodeId, applicationId],
    );
    const { body } = await fixture.get(url(), 'owner').expect(200);
    expect((body as Listed).items).toHaveLength(200);
    expect((body as Listed).truncated).toBe(true);
    expect(names(body).slice(0, 2)).toEqual(['media', 'drafts']);
  });
});
