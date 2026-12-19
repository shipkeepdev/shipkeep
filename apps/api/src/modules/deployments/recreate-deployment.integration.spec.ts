import { create } from '@bufbuild/protobuf';
import {
  type ActionRequest,
  ActionResultSchema,
  ActionUpdateSchema,
  OperationState,
} from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';

import { DeploymentPipeline } from './application/deployment-pipeline';

/**
 * `deploy.strategy: recreate` (ADR 0038) with the real pipeline, queue of actions and PostgreSQL:
 * the previous release stops first, comes back when the new one does not serve, and holds the
 * application until it does.
 */
describe('recreate deployments with PostgreSQL', () => {
  const NOW = new Date();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let nodeId: string;
  let admin: Client;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    nodeId = await enrollTestNode(fixture, { name: 'edge-main', facts: FACTS, heartbeatAt: NOW });
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  const FACTS = {
    hostname: 'edge-recreate.example.com',
    architecture: 'amd64',
    cpu_count: 8,
    memory_bytes: 2 ** 35,
  };
  const step = (key: string) => key.split(':').slice(2).join(':');
  const run = (deploymentId: string) =>
    fixture.app.get(DeploymentPipeline).run(fixture.organizationId, deploymentId, () => NOW);

  /** The server ends every action it is given, as `ends` says, and reports it over the gateway. */
  async function work(
    ends: (step: string) => 'succeeded' | 'failed' | 'unhealthy' = () => 'succeeded',
    server = nodeId,
  ): Promise<string[]> {
    const actions = fixture.app.get(AgentActions);
    const identity = { organizationId: fixture.organizationId, nodeId: server, serial: '' };
    const requests: ActionRequest[] = await actions.deliverable(identity, new Set(), NOW);
    for (const request of requests) {
      const end = ends(step(request.idempotencyKey));
      await actions.record(
        identity,
        create(ActionUpdateSchema, {
          actionId: request.actionId,
          state: end === 'failed' ? OperationState.FAILED : OperationState.SUCCEEDED,
          error: end === 'failed' ? 'action failed' : '',
          attempts: 1,
          result: create(ActionResultSchema, {
            result:
              request.action.case === 'healthCheck'
                ? { case: 'healthCheck', value: { healthy: end === 'succeeded' } }
                : { case: 'containerId', value: 'f'.repeat(64) },
          }),
        }),
        NOW,
      );
    }
    return requests.map((request) => step(request.idempotencyKey));
  }

  /** Runs the deployment until a step named `until` waits for its server, or to its end. */
  async function drive(
    deploymentId: string,
    ends?: Parameters<typeof work>[0],
    until?: string,
    server = nodeId,
  ): Promise<string[]> {
    const done: string[] = [];
    for (let round = 0; round < 30; round++) {
      if ((await run(deploymentId)) === 'done') return done;
      const { rows } = await admin.query<{ idempotency_key: string }>(
        "SELECT idempotency_key FROM agent_actions WHERE deployment_id = $1 AND state = 'queued'",
        [deploymentId],
      );
      if (until && rows.some((row) => step(row.idempotency_key).startsWith(until))) return done;
      done.push(...(await work(ends, server)));
    }
    throw new Error('the deployment did not end');
  }

  const config = (name: string, server: string) => ({
    version: 1,
    name,
    build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
    run: { port: 3000, healthcheck: { path: '/health' } },
    domains: [`${name}.example.com`],
    scale: { placement: { nodes: [server] } },
    deploy: { strategy: 'recreate' },
  });
  async function application(name: string, server = 'edge-main'): Promise<string> {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', { config: config(name, server) })
      .expect(201);
    return `${fixture.environment}/applications/${(created.body as { id: string }).id}`;
  }
  async function deploy(path: string): Promise<string> {
    const queued = await fixture.post(`${path}/deployments`, 'owner', {}).expect(201);
    const { deployment } = queued.body as { deployment: { id: string; recreate: boolean } };
    expect(deployment.recreate).toBe(true);
    return deployment.id;
  }
  const deployment = async (id: string) =>
    (
      await admin.query<{ state: string; restoring: boolean; error: string | null }>(
        'SELECT state, restoring, error FROM deployments WHERE id = $1',
        [id],
      )
    ).rows[0];
  const placed = async (path: string) =>
    (
      await admin.query<{ container: string }>(
        "SELECT container FROM allocations WHERE application_id = $1 AND state = 'placed' ORDER BY container",
        [path.split('/').at(-1)],
      )
    ).rows.map((row) => row.container.replace(/^.*-(r\d+-\d+)$/, '$1'));

  it('stops the previous release before the new one starts, and removes it once that one serves', async () => {
    const path = await application('recreate-ok');
    await drive(await deploy(path));
    const second = await deploy(path);
    const steps = await drive(second);
    expect(
      steps.map((name) => name.replace(/:.*-(r\d+-\d+)$/, ':$1').replace(nodeId, 'server')),
    ).toEqual([
      'net:server',
      'pull:server',
      'page:server',
      'stop:r1-0',
      'create:0',
      'start:0',
      'health:0',
      'route:server',
      'remove:r1-0',
    ]);
    expect(await deployment(second)).toEqual({ state: 'succeeded', restoring: false, error: null });
    expect(await placed(path)).toEqual(['r2-0']);
    const timeline = await fixture
      .get(`${path}/deployments/${second}/timeline`, 'owner')
      .expect(200);
    const states = (timeline.body as { steps: { to: string }[] }).steps.map(({ to }) => to);
    // Queued by the API's own clock, which the runs' clock is behind.
    expect(states.filter((state) => state !== 'queued')).toEqual([
      'stopping',
      'scheduling',
      'starting',
      'health_checking',
      'switching',
      'draining',
      'succeeded',
    ]);
  });

  it('puts the previous release back after a failure, and holds the application until then', async () => {
    const path = await application('recreate-failed');
    await drive(await deploy(path));
    const second = await deploy(path);
    await drive(second, (name) => (name === 'health:0' ? 'unhealthy' : 'succeeded'), 'restart');
    expect(await deployment(second)).toEqual({
      state: 'failed',
      restoring: true,
      error: 'A replica did not become healthy.',
    });
    // Nothing starts, stops or changes routes meanwhile, whoever asks and however.
    for (const request of ['deployments', 'stop', 'maintenance/enter'])
      await fixture
        .post(`${path}/${request}`, 'owner', {})
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({ code: 'previous_release_restoring' });
        });
    // The database refuses it too.
    await expect(
      admin.query(
        `INSERT INTO deployments (id, organization_id, application_id, release_id, state, plan_build,
           plan_release, trigger, started_at, updated_at)
         SELECT gen_random_uuid(), organization_id, application_id, release_id, 'queued', false,
           false, 'manual', now(), now() FROM deployments WHERE id = $1`,
        [second],
      ),
    ).rejects.toThrow(/deployments_one_active_key/);

    expect(await drive(second)).toEqual([
      expect.stringMatching(/^restart:.*-r1-0$/),
      expect.stringMatching(/^recheck:.*-r1-0$/),
      `restore:${nodeId}`,
    ]);
    expect(await deployment(second)).toMatchObject({ state: 'failed', restoring: false });
    expect(await placed(path)).toEqual(['r1-0']);
    const events = await auditLog().findMany({
      where: { targetId: second },
      // The runs' clock stands still: both events carry the same time.
      orderBy: { action: 'asc' },
    });
    const ends = events.filter((event) => /^deployment\.(failed|restored)$/.test(event.action));
    expect(ends.map((event) => [event.action, event.metadata])).toMatchObject([
      ['deployment.failed', { from: 'health_checking', routing: 'restore_previous' }],
      ['deployment.restored', { outcome: 'complete' }],
    ]);
    // Free again: the next deployment replaces release 1.
    const third = await deploy(path);
    await drive(third);
    expect(await placed(path)).toEqual(['r3-0']);
  });

  it('puts it back after a cancellation, once the server has ended what it was doing', async () => {
    const path = await application('recreate-cancelled');
    await drive(await deploy(path));
    const second = await deploy(path);
    await drive(second, undefined, 'start');
    await fixture.post(`${path}/deployments/${second}/cancel`, 'owner', {}).expect((response) => {
      expect(response.body).toMatchObject({ state: 'cancelled' });
    });
    expect(await run(second)).toBe('wait');
    expect(await work()).toEqual(['start:0']);
    expect(await drive(second)).toEqual([
      'cleanup:0',
      expect.stringMatching(/^restart:.*-r1-0$/),
      expect.stringMatching(/^recheck:.*-r1-0$/),
      `restore:${nodeId}`,
    ]);
    expect(await deployment(second)).toMatchObject({ state: 'cancelled', restoring: false });
    expect(await placed(path)).toEqual(['r1-0']);
    // Nothing is left of the new release, as a deletion of the application would check.
    await fixture.post(`${path}/stop`, 'owner', {}).expect(201);
  });

  it('asks again when the server was out of reach, and gives up on it once it is removed', async () => {
    const lost = await enrollTestNode(fixture, {
      name: 'edge-lost',
      facts: { ...FACTS, hostname: 'edge-lost.example.com' },
      heartbeatAt: NOW,
    });
    const path = await application('recreate-lost', 'edge-lost');
    await drive(await deploy(path), undefined, undefined, lost);
    const { configSha } = (await fixture.get(path, 'owner').expect(200)).body as {
      configSha: string;
    };
    await fixture
      .post(`${path}/config`, 'owner', {
        expectedConfigSha: configSha,
        config: config('recreate-lost', 'edge-main'),
      })
      .expect(200);
    const second = await deploy(path);
    // The previous replica's server stops it; the new one is not healthy where it was placed.
    for (let round = 0; round < 12 && !(await deployment(second)).restoring; round++) {
      await run(second);
      await work((name) => (name === 'health:0' ? 'failed' : 'succeeded'));
      await work(undefined, lost);
    }
    const asked = async () =>
      (
        await admin.query<{ idempotency_key: string }>(
          "SELECT idempotency_key FROM agent_actions WHERE deployment_id = $1 AND idempotency_key LIKE '%:restart:%' ORDER BY id",
          [second],
        )
      ).rows.map((row) => step(row.idempotency_key).replace(/^.*-(r1-0.*)$/, '$1'));
    for (let round = 0; round < 5 && !(await asked()).length; round++) {
      await run(second);
      await work();
    }
    expect(await asked()).toEqual(['r1-0']);
    await admin.query(
      "UPDATE agent_actions SET state = 'expired', completed_at = now() WHERE deployment_id = $1 AND state = 'queued'",
      [second],
    );
    expect(await run(second)).toBe('wait');
    expect(await asked()).toEqual(['r1-0', 'r1-0:r2']);
    expect(await deployment(second)).toMatchObject({ state: 'failed', restoring: true });

    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [lost]);
    expect(await run(second)).toBe('done');
    expect(await deployment(second)).toMatchObject({ state: 'failed', restoring: false });
    // The next deployment waits for nothing from it, and no replica stays placed there.
    const third = await deploy(path);
    await drive(third);
    expect(await deployment(third)).toMatchObject({ state: 'succeeded' });
    expect(await placed(path)).toEqual(['r3-0']);
  });

  it('keeps its states in the database: only an ended recreate deployment restores', async () => {
    const path = await application('recreate-checks');
    const id = await deploy(path);
    await expect(
      admin.query('UPDATE deployments SET restoring = true WHERE id = $1', [id]),
    ).rejects.toThrow(/deployments_restoring_check/);
    await expect(
      admin.query('UPDATE deployments SET plan_stop = true WHERE id = $1', [id]),
    ).rejects.toThrow(/deployments_plan_recreate_check/);
  });
});
