import { Client } from 'pg';

import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { DeploymentPipeline } from './application/deployment-pipeline';

/** SPEC 6: a domain points at a server, and a server routes to its own replicas only. */
describe('the server of an application through its deployments, with PostgreSQL', () => {
  // The nodes' heartbeat and the pipeline's clock: they stay ready however long this takes.
  const NOW = new Date();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  const server = (hostname: string) =>
    enrollTestNode(fixture, {
      facts: { hostname, architecture: 'amd64', cpu_count: 2, memory_bytes: 2 ** 32 },
      heartbeatAt: NOW,
    });
  const create = async (name: string) => {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name,
          // Already pinned: no registry request in tests.
          build: { type: 'image', image: `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}` },
          run: { port: 3000 },
          domains: [`${name}.example.com`],
        },
      })
      .expect(201);
    return (created.body as { id: string }).id;
  };

  /** Runs a deployment, letting the agents succeed at every action it queues. */
  async function finish(deploymentId: string): Promise<void> {
    const pipeline = fixture.app.get(DeploymentPipeline);
    for (let round = 0; round < 12; round++) {
      if ((await pipeline.run(fixture.organizationId, deploymentId, () => NOW)) === 'done') {
        // Each one ends after the one before it, though the pipeline's clock stands still.
        const { rows } = await admin.query<{ state: string; error: string | null }>(
          `UPDATE deployments SET finished_at = clock_timestamp() WHERE id = $1
           RETURNING state, error`,
          [deploymentId],
        );
        expect(rows).toEqual([{ state: 'succeeded', error: null }]);
        return;
      }
      await admin.query(
        `UPDATE agent_actions SET state = 'succeeded', completed_at = now(), updated_at = now(),
           result = jsonb_build_object('containerId', repeat('f', 64),
             'healthCheck', jsonb_build_object('healthy', true))
         WHERE deployment_id = $1 AND state = 'queued'`,
        [deploymentId],
      );
    }
    throw new Error('the deployment did not finish');
  }
  /** Deploys the application, and says which servers run it then. */
  async function deploy(applicationId: string): Promise<string[]> {
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    await finish((queued.body as { deployment: { id: string } }).deployment.id);
    return placedOn(applicationId);
  }
  /** The servers that run the application. */
  async function placedOn(applicationId: string): Promise<string[]> {
    const { rows } = await admin.query<{ node_id: string }>(
      "SELECT node_id FROM allocations WHERE application_id = $1 AND state = 'placed'",
      [applicationId],
    );
    return rows.map((row) => row.node_id);
  }

  it('stays on its server when another one has more room, and after a stop', async () => {
    const first = await server('first.example.com');
    const web = await create('web');
    expect(await deploy(web)).toEqual([first]);

    const second = await server('second.example.com');
    expect(await deploy(web)).toEqual([first]);
    expect(await deploy(web)).toEqual([first]);
    // A new application still goes where there is most room.
    expect(await deploy(await create('another'))).toEqual([second]);

    const stopping = await fixture
      .post(`${fixture.environment}/applications/${web}/stop`, 'owner', {})
      .expect(201);
    await finish((stopping.body as { id: string }).id);
    await admin.query(
      "UPDATE allocations SET memory_bytes = 3 * 2::bigint ^ 30 / 2 WHERE state = 'placed'",
    );
    // Its server is the busier one now.
    await admin.query(
      "UPDATE allocations SET node_id = $1 WHERE state = 'placed' AND node_id = $2",
      [first, second],
    );
    expect(await deploy(web)).toEqual([first]);

    // Lost, its server cannot take it: it runs on the other one, and stays there from then on.
    await admin.query("UPDATE nodes SET status = 'down' WHERE id = $1", [first]);
    expect(await deploy(web)).toEqual([second]);
    await admin.query("UPDATE nodes SET status = 'ready' WHERE id = $1", [first]);
    expect(await deploy(web)).toEqual([second]);
  });

  it('waits for its server when that one has been quiet for a moment, and leaves it once it is down', async () => {
    const heard = (node: string, secondsAgo: number) =>
      admin.query('UPDATE nodes SET last_heartbeat_at = $2 WHERE id = $1', [
        node,
        new Date(NOW.getTime() - secondsAgo * 1000),
      ]);
    const own = await server('own.example.com');
    await admin.query("UPDATE nodes SET status = 'down' WHERE id <> $1", [own]);
    const quiet = await create('quiet');
    expect(await deploy(quiet)).toEqual([own]);
    await server('other.example.com');

    // Seen on a real server, 24 December 2026: its last recorded heartbeat was 15.01 s old.
    await heard(own, 15.01);
    const queued = await fixture
      .post(`${fixture.environment}/applications/${quiet}/deployments`, 'owner', {})
      .expect(201);
    const { id } = (queued.body as { deployment: { id: string } }).deployment;
    const pipeline = fixture.app.get(DeploymentPipeline);
    for (let run = 0; run < 2; run++)
      expect(await pipeline.run(fixture.organizationId, id, () => NOW)).toBe('wait');
    const { rows } = await admin.query('SELECT state, error FROM deployments WHERE id = $1', [id]);
    expect(rows).toEqual([{ state: 'scheduling', error: null }]);
    await heard(own, 0);
    await finish(id);
    expect(await placedOn(quiet)).toEqual([own]);

    await heard(own, 60);
    const [elsewhere] = await deploy(quiet);
    expect(elsewhere).not.toBe(own);
    // Why it left is kept with the placement.
    const { rows: events } = await admin.query<{ metadata: { left?: unknown } }>(
      "SELECT metadata FROM audit_events WHERE action = 'deployment.placed' ORDER BY created_at DESC, id DESC LIMIT 1",
    );
    expect(events[0]?.metadata.left).toBe(`${own}: not_ready`);
  });
});
