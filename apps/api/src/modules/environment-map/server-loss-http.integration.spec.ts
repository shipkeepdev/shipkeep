import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { applicationRows, imageConfig as config } from '../../testing/application-rows';
import {
  backupRow,
  databaseAllocationRow,
  databaseRow,
  insertRow,
  volumeBackup,
  volumeRow,
} from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { ApiTokenCommands } from '../identity/application/api-token-commands';

interface LossBody {
  readonly server: unknown;
  readonly applications: readonly (Readonly<Record<string, unknown>> & { readonly id: string })[];
  readonly databases: readonly unknown[];
  readonly volumes: readonly unknown[];
  readonly truncated: boolean;
}

/** What a `shipkeep.yml` says beside its name and its image. */
type Declares = Readonly<Record<string, unknown>> & { readonly scale?: object };

const GiB = 2 ** 30;

/** What an environment would lose with a server, over HTTP on a real PostgreSQL (ADR 0045). */
describe('an environment without one of its servers', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let rows: ReturnType<typeof applicationRows>;
  /** The server to lose, one that has room, one that is full, and one that holds nothing here. */
  let lost: string;
  let roomy: string;
  let small: string;
  let empty: string;
  const ids: Record<string, string> = {};

  const needs = (memory: string, declares: Declares = {}) => ({
    resources: { cpu: 0.1, memory },
    ...declares,
  });
  /** An application that runs with a replica on each of these servers. */
  async function running(
    name: string,
    declares: Declares,
    nodes: readonly string[],
    reserved: { readonly memoryBytes?: number } = {},
  ) {
    const declared = config(name, {
      ...declares,
      scale: { ...declares.scale, replicas: nodes.length },
    });
    const id = await rows.application(name, declared);
    ids[name] = id;
    await rows.deployed(
      id,
      1,
      declared,
      { minutes: 10 },
      nodes.map((node) => ({ node, state: 'running', ...reserved })),
    );
    return id;
  }
  const without = (nodeId: string) => `${fixture.environment}/map/without/${nodeId}`;
  const ask = async (nodeId = lost) =>
    (await fixture.get(without(nodeId), 'owner').expect(200)).body as LossBody;
  const named = (loss: LossBody, name: string) => {
    const found = loss.applications.find(({ id }) => id === ids[name]);
    if (!found) throw new Error(`${name} is not in the answer`);
    return found;
  };

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    rows = applicationRows(fixture, admin);
    const server = (name: string, memory_bytes: number) =>
      enrollTestNode(fixture, {
        facts: { hostname: name, architecture: 'amd64', cpu_count: 8, memory_bytes },
        name,
        // Ready for the whole run.
        heartbeatAt: new Date(Date.now() + 3600_000),
      });
    lost = await server('fsn-1', 32 * GiB);
    roomy = await server('par-1', 4 * GiB);
    small = await server('nbg-1', GiB / 8);
    empty = await server('hel-1', GiB / 8);

    const orders = databaseRow(fixture, { name: 'orders-db' });
    ids['orders-db'] = orders.id;
    await insertRow(admin, 'databases', orders);
    await insertRow(admin, 'allocations', databaseAllocationRow(orders, lost));
    const data = { database_id: orders.id, name: 'data', detached_at: null };
    await insertRow(admin, 'volumes', volumeRow(fixture, lost, data));
    await insertRow(admin, 'backups', backupRow(orders));

    await running('api', { databases: [{ ref: 'orders-db', env: 'DATABASE_URL' }] }, [lost]);
    // Its containers are elsewhere, and its database is not.
    await running('reports', { databases: [{ ref: 'orders-db', env: 'DATABASE_URL' }] }, [roomy]);
    await running('elsewhere', needs('128Mi'), [small]);
    await running('huge', needs('16Gi'), [lost]);
    // Each has room there, and not the two of them together.
    await running('pair-a', needs('2Gi'), [lost]);
    await running('pair-b', needs('2Gi'), [lost]);
    await running('web', needs('256Mi'), [lost, roomy]);
    // First by its name, and it still runs: it takes no room from those that do not.
    await running('ahead', needs('1Gi'), [lost, roomy]);

    const mounts = { volumes: [{ name: 'uploads', mount: '/data', size: '1Gi' }] };
    for (const [name, backed] of [
      ['files', true],
      ['parked', false],
    ] as const) {
      const id = await running(name, mounts, [lost]);
      const volume = volumeRow(fixture, lost, { application_id: id, detached_at: null });
      ids[`${name}/uploads`] = volume.id;
      await insertRow(admin, 'volumes', volume);
      if (backed) await insertRow(admin, 'backups', backupRow(volume, volumeBackup(volume)));
    }
    await rows.deployed(ids['parked'] ?? '', 2, config('parked', mounts), {
      minutes: 1,
      plan_stop: true,
    });
    // What a deleted application left.
    const orphan = volumeRow(fixture, lost, { name: 'old' });
    ids['old'] = orphan.id;
    await insertRow(admin, 'volumes', orphan);
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
  });

  it('names what has something there, and nothing else', async () => {
    const loss = await ask();
    expect(loss.server).toEqual({ id: lost, name: 'fsn-1', status: 'ready' });
    expect(loss.truncated).toBe(false);
    // `elsewhere` runs on another server, and `parked` is stopped: neither would stop.
    expect(loss.applications.map(({ id }) => id)).toEqual(
      ['ahead', 'api', 'files', 'huge', 'pair-a', 'pair-b', 'reports', 'web'].map(
        (name) => ids[name],
      ),
    );
  });

  it('keeps what runs elsewhere, and says where a deployment would put the rest', async () => {
    expect(named(await ask(), 'web')).toEqual({
      id: ids['web'],
      state: 'degraded',
      running: 1,
      databases: [],
      volumes: [],
      recovery: 'redeploy',
      servers: [{ id: roomy, name: 'par-1', replicas: 2 }],
      refusal: null,
    });
  });

  it('never moves what has data there: its way back is a backup', async () => {
    const loss = await ask();
    const restore = { recovery: 'restore', servers: [], refusal: null };
    expect(named(loss, 'api')).toMatchObject({
      ...restore,
      state: 'down',
      databases: [ids['orders-db']],
    });
    expect(named(loss, 'reports')).toMatchObject({
      ...restore,
      state: 'running',
      running: 1,
      databases: [ids['orders-db']],
    });
    expect(named(loss, 'files')).toMatchObject({
      ...restore,
      state: 'down',
      volumes: [ids['files/uploads']],
    });
  });

  it('tells what would be lost, a stopped or a deleted application included', async () => {
    const { databases, volumes } = await ask();
    const lastBackupAt = expect.stringMatching(/^\d{4}-.*Z$/) as string;
    expect(databases).toEqual([{ id: ids['orders-db'], lastBackupAt }]);
    expect(volumes).toHaveLength(3);
    expect(volumes).toEqual(
      expect.arrayContaining([
        {
          id: ids['files/uploads'],
          name: 'uploads',
          applicationId: ids['files'],
          lastBackupAt,
        },
        {
          id: ids['parked/uploads'],
          name: 'uploads',
          applicationId: ids['parked'],
          lastBackupAt: null,
        },
        { id: ids['old'], name: 'old', applicationId: null, lastBackupAt: null },
      ]),
    );
  });

  it('counts the room that those before took, as the deployments would', async () => {
    const loss = await ask();
    expect(named(loss, 'huge')).toMatchObject({
      recovery: 'refused',
      servers: [],
      refusal: expect.stringMatching(/^No node can run replica 1 of 1 \(.*par-1: /) as string,
    });
    expect(named(loss, 'pair-a')).toMatchObject({
      state: 'down',
      recovery: 'redeploy',
      servers: [{ id: roomy, name: 'par-1', replicas: 1 }],
    });
    expect(named(loss, 'pair-b')).toMatchObject({
      recovery: 'refused',
      refusal: expect.stringContaining('not enough free memory') as string,
    });
    expect(named(loss, 'ahead')).toMatchObject({ state: 'degraded', recovery: 'refused' });
    // The server that is gone refuses nothing, and is nowhere in the answer.
    expect(JSON.stringify(loss.applications)).not.toContain('fsn-1');
  });

  it('deploys nothing that is in maintenance, and keeps no room for it', async () => {
    const declares = needs('2Gi', { scale: { replicas: 1, placement: { nodes: ['par-1'] } } });
    // Before the pairs by its name: it would take the room of one of them.
    const id = await running('closed', declares, [lost]);
    const closed = config('closed', declares);
    await rows.deployed(id, 2, closed, { minutes: 1, plan_maintenance: 'enter' }, [
      { node: lost, state: 'running' },
    ]);
    const loss = await ask();
    expect(named(loss, 'closed')).toMatchObject({
      state: 'maintenance',
      recovery: 'refused',
      servers: [],
      refusal: 'The application is in maintenance: leave maintenance before deploying it.',
    });
    expect(named(loss, 'pair-a')).toMatchObject({ recovery: 'redeploy' });
  });

  it('shows the same volumes on the map, and the servers that hold them', async () => {
    const { body } = await fixture.get(`${fixture.environment}/map`, 'owner').expect(200);
    const map = body as { applications: { name: string; volumes: unknown[] }[] };
    const volumes = Object.fromEntries(map.applications.map((one) => [one.name, one.volumes]));
    expect(volumes).toMatchObject({
      files: [{ id: ids['files/uploads'], name: 'uploads', serverId: lost }],
      parked: [{ id: ids['parked/uploads'], serverId: lost, lastBackupAt: null }],
      web: [],
    });
  });

  it('is a question: it changes nothing, and two answers are the same', async () => {
    const state = async () => {
      const counts = await admin.query<Record<string, string>>(
        `SELECT (SELECT count(*) FROM audit_events) AS audits,
           (SELECT count(*) FROM deployments) AS deployments,
           (SELECT count(*) FROM agent_actions) AS actions,
           (SELECT md5(string_agg(a::text, '' ORDER BY a.id)) FROM allocations a) AS replicas,
           (SELECT md5(string_agg(v::text, '' ORDER BY v.id)) FROM volumes v) AS volumes`,
      );
      return counts.rows[0];
    };
    const before = await state();
    expect(await ask()).toEqual(await ask());
    expect(await state()).toEqual(before);
  });

  it('answers for a server of the map, and for no other', async () => {
    expect((await ask(small)).applications).toMatchObject([{ id: ids['elsewhere'] }]);
    for (const id of [empty, uuidv7()]) {
      const { body } = await fixture.get(without(id), 'owner').expect(404);
      expect(body).toMatchObject({ type: expect.stringContaining('node_not_found') as string });
    }
    await fixture.get(without('not-a-server'), 'owner').expect(400);
    const foreign = without(lost).replace(fixture.organizationId, fixture.foreignId);
    await fixture.get(foreign, 'owner').expect(404);
  });

  it('gives the room of the replicas that those before replace to those after', async () => {
    const server = (name: string, memory_bytes: number) =>
      enrollTestNode(fixture, {
        facts: { hostname: name, architecture: 'amd64', cpu_count: 8, memory_bytes },
        name,
        heartbeatAt: new Date(Date.now() + 3600_000),
      });
    const gone = await server('ams-1', 32 * GiB);
    // Room for the four new replicas, and not for an old one beside them.
    const only = await server('waw-1', 4.75 * GiB);
    for (const name of ['twin-a', 'twin-b']) {
      const scale = { replicas: 2, placement: { nodes: ['ams-1', 'waw-1'] } };
      await running(name, needs('1Gi', { scale }), [gone, only], { memoryBytes: GiB });
    }
    const loss = await ask(gone);
    for (const name of ['twin-a', 'twin-b'])
      expect(named(loss, name)).toMatchObject({
        state: 'degraded',
        recovery: 'redeploy',
        servers: [{ id: only, name: 'waw-1', replicas: 2 }],
      });
  });

  it('is for who may deploy there, people and tokens', async () => {
    for (const actor of ['admin', 'environmentAdmin'] as const)
      await fixture.get(without(lost), actor).expect(200);
    // The environment is protected, so a developer does not deploy to it.
    for (const actor of ['environmentViewer', 'projectDeveloper', 'outsider'] as const)
      await fixture.get(without(lost), actor).expect(404);

    const user = await fixture.prisma.user.findUniqueOrThrow({
      where: { id: fixture.actors.admin.id },
    });
    const { organizationId, projectId, environmentId } = fixture;
    for (const [permission, status] of [
      ['deploy.run', 200],
      ['environment.read', 403],
    ] as const) {
      await fixture.prisma.identityThrottle.deleteMany();
      const grant = await fixture.app.get(ApiTokenCommands).create(
        { ...fixture.owner, userId: user.id, securityVersion: user.securityVersion },
        {
          name: permission,
          scopes: [{ permission, organizationId, projectId, environmentId }],
          expiresAt: new Date(Date.now() + 3600_000),
        },
        fixture.password,
        {},
      );
      await fixture
        .http()
        .get(without(lost))
        .set('Authorization', `Bearer ${grant.token.expose()}`)
        .expect(status);
    }
  });
});
