import { fromBinary } from '@bufbuild/protobuf';
import { ActionRequestSchema } from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';

import { DeploymentPipeline } from './application/deployment-pipeline';

/**
 * The volumes of an application over its releases (ADR 0038, #732), with the real pipeline and
 * PostgreSQL. What its files go through on a real server is in volumes.server.spec.ts.
 */
describe('volumes of an application with PostgreSQL', () => {
  const NOW = new Date();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let first: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    const server = (name: string) =>
      enrollTestNode(fixture, {
        name,
        facts: { architecture: 'amd64', cpu_count: 8, memory_bytes: 2 ** 34 },
        heartbeatAt: NOW,
      });
    first = await server('edge-a');
    await server('edge-b');
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  const config = (name: string, volumes: readonly string[], server?: string) => ({
    version: 1,
    name,
    build: { type: 'image', image: `ghcr.io/acme/files@sha256:${'c'.repeat(64)}` },
    run: { port: 3000 },
    volumes: volumes.map((volume) => ({ name: volume, path: `/srv/${volume}` })),
    ...(server ? { scale: { placement: { nodes: [server] } } } : {}),
  });
  async function create(name: string, volumes: readonly string[]): Promise<string> {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: config(name, volumes, 'edge-a'),
      })
      .expect(201);
    return (created.body as { id: string }).id;
  }
  /**
   * Deploys, with the servers succeeding at everything, and answers how it ended. With `gone`,
   * they have no volume that must exist, as after their disk was replaced. Without `answered`,
   * they do nothing yet.
   */
  async function deploy(
    id: string,
    next?: object,
    gone = false,
    answered = true,
  ): Promise<{ id: string; state: string; error: string | null }> {
    const path = `${fixture.environment}/applications/${id}`;
    if (next) {
      const { configSha } = (await fixture.get(path, 'owner').expect(200)).body as {
        configSha: string;
      };
      await fixture
        .post(`${path}/config`, 'owner', { expectedConfigSha: configSha, config: next })
        .expect(200);
    }
    const queued = await fixture.post(`${path}/deployments`, 'owner', {}).expect(201);
    const deploymentId = (queued.body as { deployment: { id: string } }).deployment.id;
    return follow(id, deploymentId, gone, answered);
  }
  /** Runs a deployment, whose server does what it is asked, or does not answer yet. */
  async function follow(
    id: string,
    deploymentId: string,
    gone = false,
    answered = true,
  ): Promise<{ id: string; state: string; error: string | null }> {
    const path = `${fixture.environment}/applications/${id}`;
    const pipeline = fixture.app.get(DeploymentPipeline);
    for (let round = 0; round < 20; round++) {
      if ((await pipeline.run(fixture.organizationId, deploymentId, () => NOW)) === 'done') break;
      if (!answered) break;
      if (gone)
        await admin.query(
          `UPDATE agent_actions SET state = 'compensated', completed_at = now(), updated_at = now(),
             error = 'the volume is not on the server any more'
           WHERE deployment_id = $1 AND state = 'queued' AND kind = 'ensureVolume'`,
          [deploymentId],
        );
      await admin.query(
        `UPDATE agent_actions SET state = 'succeeded', completed_at = now(), updated_at = now(),
           result = jsonb_build_object('containerId', md5(idempotency_key))
         WHERE deployment_id = $1 AND state = 'queued'`,
        [deploymentId],
      );
    }
    return (await fixture.get(`${path}/deployments/${deploymentId}`, 'owner').expect(200)).body as {
      id: string;
      state: string;
      error: string | null;
    };
  }
  const volumes = async (id: string) =>
    (
      await admin.query<{ name: string; node_id: string; docker_name: string; detached: boolean }>(
        `SELECT name, node_id, docker_name, detached_at IS NOT NULL AS detached FROM volumes
         WHERE application_id = $1 ORDER BY name`,
        [id],
      )
    ).rows;
  const audited = async (id: string) =>
    (
      await auditLog().findMany({
        where: { targetType: 'volume' },
        orderBy: { id: 'asc' },
      })
    )
      .filter((event) => (event.metadata as { applicationId?: string }).applicationId === id)
      .map((event) => [event.action, (event.metadata as { name?: string }).name]);

  it('creates, detaches and attaches again the same volume, on the same server', async () => {
    const id = await create('files', ['uploads', 'cache']);
    expect(await deploy(id)).toMatchObject({ state: 'succeeded' });
    const uploads = {
      name: 'uploads',
      node_id: first,
      docker_name: `sk-vol-${id.slice(-12)}-uploads`,
      detached: false,
    };
    expect(await volumes(id)).toMatchObject([{ name: 'cache', detached: false }, uploads]);

    // Removed from the file: detached once the release without it serves, and kept.
    expect(await deploy(id, config('files', ['cache']))).toMatchObject({ state: 'succeeded' });
    expect(await volumes(id)).toMatchObject([
      { name: 'cache', detached: false },
      { ...uploads, detached: true },
    ]);
    expect(await deploy(id, config('files', ['cache', 'uploads']))).toMatchObject({
      state: 'succeeded',
    });
    expect(await volumes(id)).toMatchObject([{ name: 'cache', detached: false }, uploads]);
    expect(await audited(id)).toEqual([
      ['volume.created', 'uploads'],
      ['volume.created', 'cache'],
      ['volume.made', 'cache'],
      ['volume.made', 'uploads'],
      ['volume.detached', 'uploads'],
      ['volume.attached', 'uploads'],
    ]);
    // Whoever reads the environment reads where its files are, and nobody else.
    const path = `${fixture.environment}/applications/${id}/volumes`;
    const listed = await fixture.get(path, 'environmentViewer').expect(200);
    expect((listed.body as { items: unknown[] }).items).toMatchObject([
      { name: 'cache', nodeName: 'edge-a', detachedAt: null },
      { name: 'uploads', nodeId: first, detachedAt: null },
    ]);
    await fixture.get(path, 'outsider').expect(404);
    // Nothing ever asked a server to remove one.
    const removals = await admin.query("SELECT 1 FROM agent_actions WHERE kind = 'removeVolume'");
    expect(removals.rowCount).toBe(0);
  });

  it('asks for what a server made as what must exist, and says so when it is gone', async () => {
    const id = await create('kept', ['data']);
    const asked = async () => {
      const store = fixture.app.get<AgentActionStore>(AGENT_ACTION_STORE);
      const { rows } = await admin.query<{ node_id: string; idempotency_key: string }>(
        `SELECT node_id, idempotency_key FROM agent_actions
         WHERE application_id = $1 AND kind = 'ensureVolume' ORDER BY id`,
        [id],
      );
      return fixture.app.get(PrismaUnitOfWork).runTenant(fixture.organizationId, async () => {
        const must: boolean[] = [];
        for (const { node_id, idempotency_key } of rows) {
          const queued = await store.findByKey(fixture.organizationId, node_id, idempotency_key);
          const { action } = fromBinary(ActionRequestSchema, queued?.payload ?? new Uint8Array());
          if (action.case === 'ensureVolume') must.push(action.value.mustExist);
        }
        return must;
      });
    };
    expect(await deploy(id)).toMatchObject({ state: 'succeeded' });
    expect(await deploy(id)).toMatchObject({ state: 'succeeded' });
    expect(await asked()).toEqual([false, true]);
    // Once is enough: the second deployment had nothing to record.
    expect(await audited(id)).toEqual([
      ['volume.created', 'data'],
      ['volume.made', 'data'],
    ]);
    expect(await deploy(id, undefined, true)).toEqual(
      expect.objectContaining({
        state: 'failed',
        error: expect.stringMatching(
          /^The server no longer has a volume of this application that it made before: /,
        ) as string,
      }),
    );
    // The disk is back: so is the volume, still the one that must exist.
    expect(await deploy(id)).toMatchObject({ state: 'succeeded' });
    expect(await asked()).toEqual([false, true, true, true]);

    // A control plane restored from a backup older than the volume: it records it again under the
    // same name in Docker, and lets its server say whether it has it.
    const [before] = await volumes(id);
    await admin.query('DELETE FROM volumes WHERE application_id = $1', [id]);
    expect(await deploy(id)).toMatchObject({ state: 'succeeded' });
    expect(await volumes(id)).toEqual([before]);
    expect(await asked()).toEqual([false, true, true, true, false]);
  });

  it('says why an application cannot leave the server of its data', async () => {
    const id = await create('pinned', ['data']);
    await deploy(id);
    const moved = await deploy(id, config('pinned', ['data'], 'edge-b'));
    expect(moved).toMatchObject({
      state: 'failed',
      error:
        'The volumes of this application are on edge-a, so it runs only there, and that server cannot take it now: scale.placement.nodes does not name it.',
    });
    // The release that served still does, with its volume.
    expect(await volumes(id)).toMatchObject([{ name: 'data', detached: false }]);
  });

  it('keeps the declared sizes on the server, for every volume it holds', async () => {
    const GIB = 2 ** 30;
    // What the server's agent reports: 20 GiB free of 40.
    await admin.query(
      `UPDATE nodes SET facts = facts || '{"disk_bytes": 42949672960, "disk_free_bytes": 21474836480}'
       WHERE id = $1`,
      [first],
    );
    await admin.query('UPDATE volumes SET used_bytes = size_bytes, measured_at = now()');
    const sized = (name: string, size: string) => ({
      ...config(name, [], 'edge-a'),
      volumes: [{ name: 'data', path: '/data', size }],
    });
    const declare = async (name: string, size: string) => {
      const id = await create(name, []);
      return { id, deployed: await deploy(id, sized(name, size)) };
    };
    // 10 GiB, beside its own budget of 1 and the margin of 2: 7 are left of the 20.
    const large = await declare('large', '10Gi');
    expect(large.deployed).toMatchObject({ state: 'succeeded' });
    const size = async (id: string) =>
      (
        await admin.query<{ size_bytes: string }>(
          'SELECT size_bytes FROM volumes WHERE application_id = $1',
          [id],
        )
      ).rows.map((row) => Number(row.size_bytes) / GIB);
    expect(await size(large.id)).toEqual([10]);
    const second = await declare('second', '8Gi');
    expect(second.deployed).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('edge-a: not enough free disk space') as unknown,
    });
    expect(await size(second.id)).toEqual([]);

    // The application that is there deploys again, and raises its size while there is room.
    expect(await deploy(large.id, sized('large', '17Gi'))).toMatchObject({ state: 'succeeded' });
    expect(await size(large.id)).toEqual([17]);
    expect(await deploy(large.id, sized('large', '18Gi'))).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('not enough free disk space') as unknown,
    });
    expect(await size(large.id)).toEqual([17]);

    // Past its size, its server takes nothing new, and it still deploys.
    await admin.query(
      `UPDATE volumes SET used_bytes = size_bytes + 1, measured_at = now()
       WHERE application_id = $1`,
      [large.id],
    );
    const blocked = await create('blocked', []);
    expect(await deploy(blocked)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining(
        'edge-a: one of its volumes has grown past its size',
      ) as unknown,
    });
    expect(await deploy(large.id, sized('large', '17Gi'))).toMatchObject({ state: 'succeeded' });
    expect(await audited(large.id)).toEqual([
      ['volume.created', 'data'],
      ['volume.made', 'data'],
      ['volume.resized', 'data'],
    ]);

    // Once its size is raised, the server takes the other one.
    expect(await deploy(large.id, sized('large', '18Gi'))).toMatchObject({ state: 'succeeded' });
    expect(await size(large.id)).toEqual([18]);
    expect(await deploy(blocked)).toMatchObject({ state: 'succeeded' });
  });

  it('keeps the room of a volume from its placement on, before its server was asked for it', async () => {
    await admin.query('UPDATE volumes SET used_bytes = size_bytes, measured_at = now()');
    const sized = (name: string, size: string) => ({
      ...config(name, [], 'edge-a'),
      volumes: [{ name: 'data', path: '/data', size }],
    });
    // 10 GiB of the 20 that are free: its server has not pulled the image yet.
    const early = await create('early', []);
    const waiting = await deploy(early, sized('early', '10Gi'), false, false);
    expect(waiting.error).toBeNull();
    expect(await volumes(early)).toEqual([]);
    const late = await create('late', []);
    expect(await deploy(late, sized('late', '8Gi'))).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('edge-a: not enough free disk space') as unknown,
    });
    expect(await follow(early, waiting.id)).toMatchObject({ state: 'succeeded' });
    expect(await volumes(early)).toMatchObject([{ name: 'data', detached: false }]);
  });

  it('refuses on save two releases or two names on the same files, and a backup that never runs', async () => {
    const base = config('refused', ['data']);
    for (const [change, path] of [
      [{ deploy: { strategy: 'rolling' } }, '/deploy/strategy'],
      [{ volumes: [...base.volumes, ...base.volumes] }, '/volumes/1/name'],
    ] as const) {
      const refused = await fixture
        .post(`${fixture.environment}/applications`, 'owner', { config: { ...base, ...change } })
        .expect(400);
      expect(refused.body).toMatchObject({
        code: 'invalid_application_config',
        details: { issues: expect.arrayContaining([expect.objectContaining({ path })]) as unknown },
      });
    }
    const backup = { schedule: '0 3 * * *' };
    const refused = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: { ...base, volumes: [{ name: 'data', path: '/data', backup }] },
      })
      .expect(400);
    expect(refused.body).toMatchObject({
      code: 'unsupported_config_field',
      details: { field: '/volumes/0/backup' },
    });
  });
});
