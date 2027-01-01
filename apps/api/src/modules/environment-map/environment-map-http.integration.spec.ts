import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import {
  backupRow,
  databaseAllocationRow,
  databaseRow,
  insertRow,
} from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { ApiTokenCommands } from '../identity/application/api-token-commands';

interface MapBody {
  readonly applications: readonly Readonly<Record<string, unknown>>[];
  readonly databases: readonly Readonly<Record<string, unknown>>[];
  readonly servers: readonly unknown[];
  readonly links: readonly unknown[];
  readonly truncated: boolean;
}

/** The map of an environment over HTTP, on a real PostgreSQL (ADR 0045). */
describe('the map of an environment over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  /** One server that answers, and one that stopped answering. */
  let near: string;
  let gone: string;
  const ids: Record<string, string> = {};

  const config = (name: string, declares: object = {}) => ({
    version: 1,
    name,
    build: { type: 'image', image: `ghcr.io/acme/${name}@sha256:${'c'.repeat(64)}` },
    run: { port: 3000 },
    ...declares,
  });

  async function application(name: string, current: object, environmentId = fixture.environmentId) {
    const id = uuidv7();
    await insertRow(admin, 'applications', {
      id,
      organization_id: fixture.organizationId,
      project_id: fixture.projectId,
      environment_id: environmentId,
      name,
      source: 'image',
      config: current,
      config_sha: 'a'.repeat(64),
      created_at: new Date(),
      updated_at: new Date(),
    });
    ids[name] = id;
    return id;
  }

  /** A release with its deployment, `minutes` ago, and its replicas where given. */
  async function deployed(
    applicationId: string,
    number: number,
    released: object,
    deployment: { minutes: number } & Readonly<Record<string, unknown>>,
    replicas: readonly {
      node: string;
      state: string | null;
      hosts?: string[];
      tls?: string;
    }[] = [],
  ) {
    const organization_id = fixture.organizationId;
    const { minutes, ...columns } = deployment;
    const at = new Date(Date.now() - minutes * 60_000);
    const [release_id, id] = [uuidv7(), uuidv7()];
    await insertRow(admin, 'releases', {
      id: release_id,
      organization_id,
      application_id: applicationId,
      number,
      image: `ghcr.io/acme/app@sha256:${'c'.repeat(64)}`,
      config: released,
      config_sha: 'a'.repeat(64),
      created_at: at,
    });
    await insertRow(admin, 'deployments', {
      id,
      organization_id,
      application_id: applicationId,
      release_id,
      state: 'succeeded',
      plan_build: false,
      plan_release: false,
      trigger: 'manual',
      started_at: at,
      finished_at: at,
      updated_at: at,
      ...columns,
    });
    for (const [replica, { node, state, hosts = [], tls = 'auto' }] of replicas.entries()) {
      const allocation = uuidv7();
      await insertRow(admin, 'allocations', {
        id: allocation,
        organization_id,
        application_id: applicationId,
        release_id,
        node_id: node,
        replica,
        container: `sk-${allocation.slice(-12)}-${String(replica)}`,
        port: 20_000 + Math.floor(Math.random() * 10_000),
        route_hosts: hosts,
        route_tls: tls,
        cpu_millis: 100,
        memory_bytes: 2 ** 27,
        state: 'placed',
        created_at: at,
        updated_at: at,
      });
      if (state !== null)
        await insertRow(admin, 'allocation_observations', {
          allocation_id: allocation,
          organization_id,
          state,
          observed_at: new Date(),
        });
    }
    return id;
  }

  const read = async (actor: Parameters<typeof fixture.get>[1] = 'owner') =>
    (await fixture.get(`${fixture.environment}/map`, actor).expect(200)).body as MapBody;
  const shown = (map: MapBody, name: string) => {
    const found = [...map.applications, ...map.databases].find((one) => one['name'] === name);
    if (!found) throw new Error(`${name} is not on the map`);
    return found;
  };

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    // Ready for the whole run, and silent for an hour.
    const heartbeat = (hours: number) => new Date(Date.now() + hours * 3600_000);
    near = await enrollTestNode(fixture, {
      facts: { hostname: 'fsn-1' },
      name: 'fsn-1',
      heartbeatAt: heartbeat(1),
    });
    gone = await enrollTestNode(fixture, {
      facts: { hostname: 'par-1' },
      name: 'par-1',
      heartbeatAt: heartbeat(-1),
    });
    await enrollTestNode(fixture, { facts: { hostname: 'spare' }, name: 'spare', ready: false });

    const orders = databaseRow(fixture, { name: 'orders-db' });
    ids['orders-db'] = orders.id;
    await insertRow(admin, 'databases', orders);
    await insertRow(admin, 'allocations', databaseAllocationRow(orders, near));
    await insertRow(admin, 'volumes', {
      id: uuidv7(),
      organization_id: fixture.organizationId,
      project_id: fixture.projectId,
      environment_id: fixture.environmentId,
      node_id: near,
      database_id: orders.id,
      name: 'data',
      docker_name: `sk-vol-${orders.id.slice(-12)}-data`,
      size_bytes: 10 * 2 ** 30,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await insertRow(admin, 'backups', backupRow(orders));

    // Its current configuration is not deployed yet: the map shows what runs.
    const served = config('web', {
      domains: ['shop.example.com'],
      scale: { replicas: 3 },
      env: { API_URL: 'http://api:3000', GREETING: 'hello from shop.example.com.evil.example' },
    });
    const web = await application('web', config('web', { domains: ['soon.example.com'] }));
    await deployed(web, 1, config('web', { domains: ['old.example.com'] }), { minutes: 60 });
    await deployed(web, 2, served, { minutes: 30 }, [
      { node: near, state: 'running', hosts: ['shop.example.com', 'web.fsn-1.example.com'] },
      { node: near, state: 'exited', hosts: ['shop.example.com', 'web.fsn-1.example.com'] },
      // It ran when its server last spoke, an hour ago.
      { node: gone, state: 'running', hosts: ['shop.example.com'] },
    ]);
    ids['failed'] = await deployed(web, 3, served, { minutes: 5, state: 'failed', error: 'no' });

    const declared = {
      databases: [{ ref: 'orders-db', env: 'DATABASE_URL' }],
      env: { PUBLIC_URL: 'https://key:s3cret@shop.example.com/t0ken' },
      secrets: ['SESSION_KEY'],
    };
    const api = await application('api', config('api', declared));
    await deployed(api, 1, config('api', declared), { minutes: 20 }, [
      { node: near, state: 'running', hosts: ['api.203-0-113-7.sslip.io'], tls: 'off' },
    ]);
    const jobs = await application('jobs', config('jobs', { domains: ['jobs.example.com'] }));
    await deployed(jobs, 1, config('jobs', { domains: ['before.example.com'] }), { minutes: 9 });
    await deployed(jobs, 2, config('jobs'), { minutes: 8, plan_stop: true });
    await application('draft', config('draft'));
    const staging = uuidv7();
    await insertRow(admin, 'environments', {
      id: staging,
      organization_id: fixture.organizationId,
      project_id: fixture.projectId,
      name: 'staging',
      updated_at: new Date(),
    });
    await application('elsewhere', config('elsewhere'), staging);
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
  });

  it('says what runs, and not how the last deployment ended', async () => {
    const map = await read();
    expect(map.applications.map(({ name, state }) => [name, state])).toEqual([
      ['api', 'running'],
      ['draft', 'not_deployed'],
      ['jobs', 'stopped'],
      ['web', 'degraded'],
    ]);
    expect(shown(map, 'web')).toMatchObject({
      release: 2,
      asked: 3,
      // The one on the server that does not answer is not known to run.
      servers: [
        { id: near, replicas: 2, running: 1 },
        { id: gone, replicas: 1, running: 0 },
      ],
      deployment: { id: ids['failed'], state: 'failed', stop: false, recreate: false },
    });
    expect(shown(map, 'draft')).toMatchObject({ release: null, servers: [], deployment: null });
    expect(map.truncated).toBe(false);
  });

  it('gives the domains of the release that serves, or those declared when none does', async () => {
    const map = await read();
    expect(shown(map, 'web')['domains']).toEqual([
      { hostname: 'shop.example.com', automatic: false, https: true },
      { hostname: 'web.fsn-1.example.com', automatic: true, https: true },
    ]);
    expect(shown(map, 'api')['domains']).toEqual([
      { hostname: 'api.203-0-113-7.sslip.io', automatic: true, https: false },
    ]);
    expect(shown(map, 'jobs')).toMatchObject({
      release: null,
      domains: [{ hostname: 'jobs.example.com', automatic: false, https: true }],
    });
  });

  it('gives each database as its own route does, with its last backup', async () => {
    const [database] = (await read()).databases;
    const own = await fixture.get(`${fixture.environment}/databases`, 'owner').expect(200);
    const [whole] = (own.body as { items: object[] }).items;
    expect(whole).toMatchObject(database);
    expect(database).toMatchObject({ name: 'orders-db', server: { id: near, name: 'fsn-1' } });
    expect((database['backup'] as { lastSucceededAt: string }).lastSucceededAt).toEqual(
      expect.any(String),
    );
  });

  it('names the servers that hold something, and nothing else of them', async () => {
    expect((await read()).servers).toEqual([
      { id: near, name: 'fsn-1', status: 'ready' },
      { id: gone, name: 'par-1', status: 'down' },
    ]);
  });

  it('links what names what, and keeps the values to itself', async () => {
    const map = await read();
    expect(map.links).toEqual([
      { from: ids['api'], to: ids['orders-db'], variables: ['DATABASE_URL'] },
      { from: ids['api'], to: ids['web'], variables: ['PUBLIC_URL'] },
      { from: ids['web'], to: ids['api'], variables: ['API_URL'] },
    ]);
    expect(JSON.stringify(map)).not.toMatch(/s3cret|t0ken|hello|SESSION_KEY/);
  });

  it('is for who may read the environment, people and tokens', async () => {
    for (const actor of ['environmentViewer', 'projectViewer', 'admin'] as const)
      expect((await read(actor)).applications).toHaveLength(4);
    for (const actor of ['member', 'outsider'] as const)
      await fixture.get(`${fixture.environment}/map`, actor).expect(404);
    const foreign = fixture.environment.replace(fixture.organizationId, fixture.foreignId);
    await fixture.get(`${foreign}/map`, 'owner').expect(404);

    const user = await fixture.prisma.user.findUniqueOrThrow({
      where: { id: fixture.actors.admin.id },
    });
    const { organizationId, projectId, environmentId } = fixture;
    for (const [permission, status] of [
      ['environment.read', 200],
      ['node.manage', 403],
    ] as const) {
      await fixture.prisma.identityThrottle.deleteMany();
      const scope =
        permission === 'node.manage'
          ? { permission, organizationId }
          : { permission, organizationId, projectId, environmentId };
      const grant = await fixture.app
        .get(ApiTokenCommands)
        .create(
          { ...fixture.owner, userId: user.id, securityVersion: user.securityVersion },
          { name: permission, scopes: [scope], expiresAt: new Date(Date.now() + 3600_000) },
          fixture.password,
          {},
        );
      await fixture
        .http()
        .get(`${fixture.environment}/map`)
        .set('Authorization', `Bearer ${grant.token.expose()}`)
        .expect(status);
    }
  });

  it('says when there is more than it shows', async () => {
    for (let i = 0; i < 197; i++)
      await application(`many-${String(i).padStart(3, '0')}`, config(`many-${String(i)}`));
    const map = await read();
    expect(map.applications).toHaveLength(200);
    expect(map.truncated).toBe(true);
    // `web` comes after the two hundred shown: nothing points to it.
    expect(map.links).toEqual([
      { from: ids['api'], to: ids['orders-db'], variables: ['DATABASE_URL'] },
    ]);
  });
});
