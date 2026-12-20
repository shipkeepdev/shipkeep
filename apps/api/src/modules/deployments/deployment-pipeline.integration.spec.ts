import { create } from '@bufbuild/protobuf';
import {
  ActionResultSchema,
  ActionUpdateSchema,
  HealthCheckResultSchema,
  OperationState,
} from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { JobQueue } from '../../platform/jobs/job-queue';
import { AgentActions } from '../fleet/application/agent-actions';

import { DeploymentPipeline } from './application/deployment-pipeline';
import { DeploymentQueue } from './infrastructure/deployment-queue';
import { DeploymentWorker } from './infrastructure/deployment-worker';

/** What a server answers once it did what it was asked. */
function answer(kind: string | undefined) {
  if (kind === 'pullImage')
    return create(ActionResultSchema, {
      result: { case: 'imageDigest', value: `sha256:${'c'.repeat(64)}` },
    });
  if (kind === 'createContainer')
    return create(ActionResultSchema, { result: { case: 'containerId', value: 'c'.repeat(64) } });
  if (kind === 'healthCheck')
    return create(ActionResultSchema, {
      result: {
        case: 'healthCheck',
        value: create(HealthCheckResultSchema, { healthy: true, consecutiveSuccesses: 1 }),
      },
    });
  return undefined;
}

/** PLAN M3.4c4c: a queued deployment gets its pipeline job and starts on a ready node. */
describe('deployment pipeline with PostgreSQL and pg-boss', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let nodeId: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    nodeId = await enrollTestNode(fixture, {
      facts: {
        hostname: 'edge-run.example.com',
        architecture: 'amd64',
        cpu_count: 16,
        memory_bytes: 2 ** 36,
      },
    });
  });
  afterAll(async () => {
    await fixture.close();
  });

  /** A new application and its first deployment, queued. Its image is pinned: no registry is asked. */
  async function deployed(name: string, domains: string[] = []) {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name,
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
          ...(domains.length ? { domains } : {}),
        },
      })
      .expect(201);
    const application = `${fixture.environment}/applications/${(created.body as { id: string }).id}`;
    const queued = await fixture.post(`${application}/deployments`, 'owner', {}).expect(201);
    return {
      application,
      deploymentId: (queued.body as { deployment: { id: string } }).deployment.id,
    };
  }

  it('commits the run with the deployment and enqueues the first agent actions', async () => {
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'pinned-api',
          // Already pinned: no registry request in tests.
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
        },
      })
      .expect(201);
    const applicationId = (application.body as { id: string }).id;
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    const deploymentId = (queued.body as { deployment: { id: string } }).deployment.id;

    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    try {
      const jobs = await admin.query<{ singleton_key: string; data: unknown }>(
        "SELECT singleton_key, data FROM shipkeep_jobs.job WHERE name = 'deployment-run'",
      );
      expect(jobs.rows).toEqual([
        {
          singleton_key: deploymentId,
          data: { organizationId: fixture.organizationId, deploymentId },
        },
      ]);

      expect(
        await fixture.app.get(DeploymentPipeline).run(fixture.organizationId, deploymentId),
      ).toBe('wait');
      const state = await admin.query<{ state: string }>(
        'SELECT state FROM deployments WHERE id = $1',
        [deploymentId],
      );
      expect(state.rows[0]?.state).toBe('starting');
      const actions = await admin.query<{
        idempotency_key: string;
        kind: string;
        application_id: string;
        deployment_id: string;
      }>(
        'SELECT idempotency_key, kind, application_id, deployment_id FROM agent_actions WHERE node_id = $1',
        [nodeId],
      );
      expect(actions.rows).toEqual([
        {
          idempotency_key: `d:${deploymentId}:net:${nodeId}`,
          kind: 'ensureNetwork',
          // The action names the deployment that needs it (issue #263).
          application_id: applicationId,
          deployment_id: deploymentId,
        },
      ]);
      const placed = await admin.query<{
        replica: number;
        cpu_millis: number;
        memory_bytes: string;
      }>('SELECT replica, cpu_millis, memory_bytes FROM allocations WHERE node_id = $1', [nodeId]);
      // No `resources` in the configuration: the replica reserves the default limits (#301).
      expect(placed.rows).toEqual([{ replica: 0, cpu_millis: 1000, memory_bytes: '536870912' }]);
    } finally {
      await admin.end();
    }
    const events = await auditLog().findMany({
      where: { targetId: deploymentId },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((event) => event.action)).toEqual([
      'deployment.queued',
      'deployment.advanced',
      'deployment.placed',
      'deployment.advanced',
    ]);
  });

  it('links an action only to a deployment of its own application', async () => {
    const other = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'other-api',
          build: { type: 'image', image: `ghcr.io/acme/other@sha256:${'d'.repeat(64)}` },
          run: { port: 3000 },
        },
      })
      .expect(201);
    const otherId = (other.body as { id: string }).id;
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    try {
      const { rows } = await admin.query<{ id: string }>(
        'SELECT id FROM agent_actions WHERE deployment_id IS NOT NULL LIMIT 1',
      );
      const id = rows[0]?.id;
      await expect(
        admin.query('UPDATE agent_actions SET application_id = $2 WHERE id = $1', [id, otherId]),
      ).rejects.toThrow(/agent_actions_deployment_fkey/);
      await expect(
        admin.query('UPDATE agent_actions SET deployment_id = NULL WHERE id = $1', [id]),
      ).rejects.toThrow(/agent_actions_origin_check/);

      // Deleting the application keeps the node's history and clears only the link.
      await admin.query(
        'DELETE FROM applications WHERE id = (SELECT application_id FROM agent_actions WHERE id = $1)',
        [id],
      );
      const kept = await admin.query(
        'SELECT node_id, application_id, deployment_id FROM agent_actions WHERE id = $1',
        [id],
      );
      expect(kept.rows).toEqual([{ node_id: nodeId, application_id: null, deployment_id: null }]);
    } finally {
      await admin.end();
    }
  });

  it('fails a deployment whose release cannot be planned, and frees the application', async () => {
    const config = {
      version: 1,
      name: 'unplannable-api',
      build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
      run: { port: 3000 },
    };
    // Sixteen digits pass the schema and overflow the planner. Saving them is refused now...
    const refused = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: { ...config, resources: { cpu: '9999999999999999' } },
      })
      .expect(400);
    expect(refused.body).toMatchObject({
      code: 'invalid_application_config',
      details: { issues: [{ path: '/resources/cpu', message: 'must be at most 256 CPUs' }] },
    });
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', { config })
      .expect(201);
    const applicationId = (application.body as { id: string }).id;
    const deployments = `${fixture.environment}/applications/${applicationId}/deployments`;
    const queued = await fixture.post(deployments, 'owner', {}).expect(201);
    const { deployment, release } = queued.body as {
      deployment: { id: string };
      release: { id: string };
    };
    const deploymentId = deployment.id;
    // ...but a release stored before that check may still hold such a value (issue #314).
    const owner = new Client({ connectionString: fixture.databaseUrl });
    await owner.connect();
    try {
      await owner.query('BEGIN');
      await owner.query('ALTER TABLE releases DISABLE TRIGGER releases_write_once');
      await owner.query(
        `UPDATE releases SET config = jsonb_set(config, '{resources}', '{"cpu":"9999999999999999"}')
         WHERE id = $1`,
        [release.id],
      );
      await owner.query('ALTER TABLE releases ENABLE TRIGGER releases_write_once');
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }

    // The run used to throw, which only retried the job and left the deployment queued.
    expect(
      await fixture.app.get(DeploymentPipeline).run(fixture.organizationId, deploymentId),
    ).toBe('done');
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    try {
      const state = await admin.query<{ state: string; error: string }>(
        'SELECT state, error FROM deployments WHERE id = $1',
        [deploymentId],
      );
      expect(state.rows).toEqual([{ state: 'failed', error: 'The cpu value is invalid.' }]);
      const placed = await admin.query('SELECT 1 FROM allocations WHERE application_id = $1', [
        applicationId,
      ]);
      expect(placed.rowCount).toBe(0);
    } finally {
      await admin.end();
    }
    const events = await auditLog().findMany({
      where: { targetId: deploymentId },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.at(-1)?.action).toBe('deployment.failed');
    // The application's single active deployment is released: another one can be queued.
    await fixture.post(deployments, 'owner', {}).expect(201);
  });

  // Issue #486: pg-boss gave up on a deployment's run; the sweep queues it again, once.
  it('wakes a deployment whose last run failed for good', async () => {
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'stranded-api',
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
        },
      })
      .expect(201);
    const applicationId = (application.body as { id: string }).id;
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    const deploymentId = (queued.body as { deployment: { id: string } }).deployment.id;
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const jobs = async () =>
      (
        await admin.query<{ state: string }>(
          "SELECT state FROM shipkeep_jobs.job WHERE name = 'deployment-run' AND singleton_key = $1 ORDER BY created_on",
          [deploymentId],
        )
      ).rows.map((row) => row.state);
    const issued = async () =>
      (
        await admin.query<{ idempotency_key: string }>(
          'SELECT idempotency_key FROM agent_actions WHERE deployment_id = $1 ORDER BY id',
          [deploymentId],
        )
      ).rows.map((row) => row.idempotency_key);
    try {
      // A first run issued an agent action, then the job ran out of retries.
      const pipeline = fixture.app.get(DeploymentPipeline);
      expect(await pipeline.run(fixture.organizationId, deploymentId)).toBe('wait');
      const before = await issued();
      expect(before).toHaveLength(1);
      await admin.query(
        "UPDATE shipkeep_jobs.job SET state = 'failed', completed_on = now() WHERE name = 'deployment-run' AND singleton_key = $1",
        [deploymentId],
      );
      expect(await jobs()).toEqual(['failed']);
      const worker = fixture.app.get(DeploymentWorker);
      expect(await worker.sweep()).toBeGreaterThanOrEqual(1);
      expect(await jobs()).toEqual(['failed', 'created']);
      // Its latest job is queued now: a second sweep adds nothing.
      await worker.sweep();
      expect(await jobs()).toEqual(['failed', 'created']);
      // The run that resumes it issues nothing twice.
      expect(await pipeline.run(fixture.organizationId, deploymentId)).toBe('wait');
      expect(await issued()).toEqual(before);
    } finally {
      await admin.end();
    }
  });

  // Issue #486, through pg-boss itself: the database fails from before the first agent action, until the
  // job has used all its retries, and the control plane starts again.
  it('resumes at a restart a deployment whose job used all its retries before any action', async () => {
    const { deploymentId } = await deployed('exhausted-api');
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const jobs = async () =>
      (
        await admin.query<{ state: string; retry_count: number }>(
          "SELECT state, retry_count FROM shipkeep_jobs.job WHERE name = 'deployment-run' AND singleton_key = $1 ORDER BY created_on",
          [deploymentId],
        )
      ).rows;
    const issued = async () =>
      (await admin.query('SELECT 1 FROM agent_actions WHERE deployment_id = $1', [deploymentId]))
        .rowCount;
    const queue = fixture.app.get(JobQueue);
    const worker = fixture.app.get(DeploymentWorker);
    const pipeline = fixture.app.get(DeploymentPipeline);
    try {
      // The other tests' jobs leave the queue, and this one's retries come at once.
      await admin.query(
        "DELETE FROM shipkeep_jobs.job WHERE name = 'deployment-run' AND singleton_key <> $1",
        [deploymentId],
      );
      await admin.query(
        "UPDATE shipkeep_jobs.job SET retry_limit = 2, retry_delay = 0, retry_backoff = false WHERE name = 'deployment-run'",
      );
      const down = () => Promise.reject(new Error('the database does not answer'));
      const run = vi.spyOn(pipeline, 'run').mockImplementation(down);
      // Neither the run nor the job that would replace it can be written.
      const wake = vi.spyOn(fixture.app.get(DeploymentQueue), 'wake').mockImplementation(down);
      await worker.start();
      await expect
        .poll(jobs, { timeout: 30_000, interval: 250 })
        .toEqual([{ state: 'failed', retry_count: 2 }]);
      expect(run).toHaveBeenCalledTimes(3);
      expect(await issued()).toBe(0);
      await queue.offWork('deployment-run');
      worker.onModuleDestroy();
      run.mockRestore();
      wake.mockRestore();

      // The control plane starts again, with a database that answers.
      await worker.start();
      await expect.poll(issued, { timeout: 30_000, interval: 250 }).toBe(1);
    } finally {
      vi.restoreAllMocks();
      await queue.offWork('deployment-run');
      worker.onModuleDestroy();
      await admin.end();
    }
  }, 90_000);

  // Issue #485: the same as a deployment that fails, for one that somebody cancels.
  it('puts the previous domains back when a deployment that changes them is cancelled', async () => {
    const { application, deploymentId: first } = await deployed('renamed-api', ['old.example.com']);
    const actions = fixture.app.get(AgentActions);
    const pipeline = fixture.app.get(DeploymentPipeline);
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    /** The server does what it is asked; answers the hostnames of each route it was given. */
    const serve = async (deploymentId: string, until?: string) => {
      const routes: string[][] = [];
      for (let round = 0; round < 20; round++) {
        const outcome = await pipeline.run(fixture.organizationId, deploymentId);
        for (const request of await actions.deliverable(identity, new Set())) {
          if (!request.idempotencyKey.startsWith(`d:${deploymentId}:`)) continue;
          if (request.action.case === 'upsertRoute')
            routes.push([...(request.action.value.route?.hosts ?? [])]);
          await actions.record(
            identity,
            create(ActionUpdateSchema, {
              actionId: request.actionId,
              state: OperationState.SUCCEEDED,
              result: answer(request.action.case),
            }),
          );
          if (until === request.action.case) return routes;
        }
        if (outcome === 'done') return routes;
      }
      throw new Error('the deployment did not end');
    };
    expect(await serve(first)).toEqual([['old.example.com']]);
    const shown = (await fixture.get(application, 'owner').expect(200)).body as {
      config: object;
      configSha: string;
    };
    await fixture
      .post(`${application}/config`, 'owner', {
        config: { ...shown.config, domains: ['new.example.com'] },
        expectedConfigSha: shown.configSha,
      })
      .expect(200);
    const queued = await fixture.post(`${application}/deployments`, 'owner', {}).expect(201);
    const second = (queued.body as { deployment: { id: string } }).deployment.id;
    // The server routes the new name, and somebody cancels before the deployment goes on.
    expect(await serve(second, 'upsertRoute')).toEqual([['new.example.com']]);
    await fixture.post(`${application}/deployments/${second}/cancel`, 'owner', {}).expect(200);
    expect(await serve(second)).toEqual([['old.example.com']]);
    const ended = await fixture.get(`${application}/deployments/${second}`, 'owner').expect(200);
    expect(ended.body).toMatchObject({ state: 'cancelled' });
  });

  it('places on the ready node when another node has reported no capacity', async () => {
    await enrollTestNode(fixture, { name: 'edge-silent', facts: {} });
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'placed-api',
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
        },
      })
      .expect(201);
    const applicationId = (application.body as { id: string }).id;
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    const deploymentId = (queued.body as { deployment: { id: string } }).deployment.id;

    // One node without facts used to make placement throw for the whole organization.
    expect(
      await fixture.app.get(DeploymentPipeline).run(fixture.organizationId, deploymentId),
    ).toBe('wait');
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    try {
      const placed = await admin.query<{ node_id: string }>(
        'SELECT node_id FROM allocations WHERE application_id = $1',
        [applicationId],
      );
      expect(placed.rows).toEqual([{ node_id: nodeId }]);
    } finally {
      await admin.end();
    }
  });

  // The worker queues a check for later after each run that waits: it must not hide the wake that
  // an ended action sends, or every step of every deployment starts that much later.
  it('runs again as soon as a server ends an action, not at the next check', async () => {
    const server = await enrollTestNode(fixture, {
      name: 'edge-prompt',
      facts: { architecture: 'amd64', cpu_count: 2, memory_bytes: 2 ** 32 },
    });
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'prompt-api',
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
          scale: { placement: { nodes: ['edge-prompt'] } },
        },
      })
      .expect(201);
    const applicationId = (application.body as { id: string }).id;
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    const deploymentId = (queued.body as { deployment: { id: string } }).deployment.id;
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const waiting = async () =>
      (
        await admin.query<{ later: boolean }>(
          `SELECT start_after > now() AS later FROM shipkeep_jobs.job
           WHERE name = 'deployment-run' AND singleton_key = $1 AND state = 'created'`,
          [deploymentId],
        )
      ).rows.map((row) => row.later);
    try {
      // Its first job is taken, as pg-boss does, then the run waits for the server.
      await admin.query(
        "UPDATE shipkeep_jobs.job SET state = 'completed', completed_on = now() WHERE name = 'deployment-run' AND singleton_key = $1",
        [deploymentId],
      );
      await fixture.app
        .get(DeploymentWorker)
        .handle({ organizationId: fixture.organizationId, deploymentId });
      expect(await waiting()).toEqual([true]);
      const identity = { organizationId: fixture.organizationId, nodeId: server, serial: '' };
      const action = (await fixture.app.get(AgentActions).deliverable(identity, new Set())).find(
        (request) => request.idempotencyKey.startsWith(`d:${deploymentId}:`),
      );
      await fixture.app.get(AgentActions).record(
        identity,
        create(ActionUpdateSchema, {
          actionId: action?.actionId ?? '',
          state: OperationState.SUCCEEDED,
          attempts: 1,
        }),
      );
      expect(await waiting()).toEqual([false]);
    } finally {
      await admin.end();
    }
  });
});
