import { create } from '@bufbuild/protobuf';
import { ActionResultSchema, ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { GithubStandIn } from '../../testing/github-stand-in';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';
import { GITHUB_API, GITHUB_MANIFESTS } from '../git/application/ports';
import { GithubApiClient } from '../git/infrastructure/github-api.client';
import { GithubManifestClient } from '../git/infrastructure/github-manifest.client';
import { ExternalOperations } from '../operations/application/external-operations';

import { DeploymentPipeline } from './application/deployment-pipeline';
import { PushDeployments } from './application/push-deployments';
import { CommitStatusQueue } from './infrastructure/commit-status-queue';

const commit = (n: number) => String(n).repeat(40);
const CONFIG = (name: string) =>
  `version: 1\nname: ${name}\nbuild: { type: image, image: "ghcr.io/acme/billing@sha256:${'c'.repeat(64)}" }\nrun:\n  port: 3000\n`;

/**
 * #845 with PostgreSQL, the runtime role, pg-boss, the real pipeline, and a stand-in that answers
 * Shipkeep's GitHub client as GitHub documents.
 */
describe('the state of a deployment on its commit', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId = '';
  let installationId = 0;
  const github = new GithubStandIn();
  const applications: Record<string, string> = {};
  const CONTEXT = (name: string) => `shipkeep/project/production/${name}`;

  /** What the commit shows for each name, the last status received. */
  const shown = (sha: string) => {
    const last: Record<string, string> = {};
    for (const status of github.statuses)
      if (status.sha === sha) last[status.context] = status.state;
    return last;
  };
  const history = (sha: string, name: string) =>
    github.statuses
      .filter((status) => status.sha === sha && status.context === CONTEXT(name))
      .map((status) => status.state);
  const push = async (n: number) => {
    github.push(installationId, 501, 'main', commit(n));
    const { again } = await fixture.app.get(PushDeployments).handle({
      organizationId: fixture.organizationId,
      installationId,
      repositoryId: 501,
      branch: 'main',
      commit: commit(n),
      pusher: 'octocat',
    });
    expect(again).toEqual([]);
  };
  const deployment = async (name: string) =>
    (
      await admin.query<{ id: string; state: string; status_context: string | null }>(
        'SELECT id, state, status_context FROM deployments WHERE application_id = $1 ORDER BY id DESC LIMIT 1',
        [applications[name]],
      )
    ).rows[0];
  /** Runs a deployment to its end, its server answering each action. */
  const drive = async (name: string, fails = false) => {
    const { id } = await deployment(name);
    // Its server is still there: placement leaves out one that has been silent for a while.
    await admin.query('UPDATE nodes SET last_heartbeat_at = now() WHERE id = $1', [nodeId]);
    const actions = fixture.app.get(AgentActions);
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    for (let round = 0; round < 30; round++) {
      if ((await fixture.app.get(DeploymentPipeline).run(fixture.organizationId, id)) === 'done')
        return id;
      for (const request of await actions.deliverable(identity, new Set(), new Date()))
        await actions.record(
          identity,
          create(ActionUpdateSchema, {
            actionId: request.actionId,
            state: fails ? OperationState.FAILED : OperationState.SUCCEEDED,
            error: fails ? 'pull failed: DATABASE_URL=postgres://secret' : '',
            attempts: 1,
            result: create(ActionResultSchema, {
              result:
                request.action.case === 'healthCheck'
                  ? { case: 'healthCheck', value: { healthy: true } }
                  : { case: 'containerId', value: 'f'.repeat(64) },
            }),
          }),
          new Date(),
        );
    }
    throw new Error('the deployment did not end');
  };
  /** Until every change of a deployment so far was taken up by the queue's worker. */
  const settled = () =>
    vi.waitFor(
      async () => {
        const left = await admin.query(
          "SELECT 1 FROM shipkeep_jobs.job WHERE name = 'commit-statuses' AND state IN ('created', 'retry', 'active')",
        );
        expect(left.rowCount).toBe(0);
      },
      { timeout: 20_000, interval: 100 },
    );
  const eventually = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 100 });

  beforeAll(async () => {
    github.repositories.set(501, {
      id: 501,
      fullName: 'acme-corp/billing',
      branches: { main: commit(1) },
      files: { 'shipkeep.yml': CONFIG('billing'), 'worker.yml': CONFIG('worker') },
    });
    fixture = await tenantHttpFixture([
      { token: GITHUB_MANIFESTS, value: new GithubManifestClient(github.fetch) },
      { token: GITHUB_API, value: new GithubApiClient(github.fetch) },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    // A push deploys by itself in an unprotected environment only.
    await admin.query('UPDATE environments SET protected = false WHERE id = $1', [
      fixture.environmentId,
    ]);
    nodeId = await enrollTestNode(fixture, {
      facts: {
        hostname: 'edge-status.example.com',
        architecture: 'amd64',
        cpu_count: 16,
        memory_bytes: 2 ** 36,
      },
      heartbeatAt: new Date(),
    });
    const creation = await fixture
      .post(`${fixture.root}/github-app/manifests`, 'owner', { owner: 'user' })
      .expect(201);
    const { url, manifest } = creation.body as { url: string; manifest: string };
    const state = new URL(url).searchParams.get('state') ?? '';
    const code = new URL(github.register(manifest, state)).searchParams.get('code');
    await fixture.post(`${fixture.root}/github-app`, 'owner', { code, state }).expect(201);
    installationId = github.install(github.app().id, [501]).id;
    await fixture
      .post(`${fixture.root}/github-app/installations`, 'owner', { installationId })
      .expect(200);
    for (const [name, configPath] of [
      ['billing', 'shipkeep.yml'],
      ['worker', 'worker.yml'],
    ] as const) {
      const created = await fixture
        .post(`${fixture.environment}/applications/github`, 'owner', {
          installationId,
          repositoryId: 501,
          branch: 'main',
          configPath,
        })
        .expect(201);
      applications[name] = (created.body as { id: string }).id;
    }
    await fixture.app.get(CommitStatusQueue).start();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  it('shows pending then the final state of each application that follows the commit', async () => {
    await push(2);
    await eventually(() => {
      expect(shown(commit(2))).toEqual({
        [CONTEXT('billing')]: 'pending',
        [CONTEXT('worker')]: 'pending',
      });
    });
    const billing = await drive('billing');
    await drive('worker', true);
    await eventually(() => {
      expect(shown(commit(2))).toEqual({
        [CONTEXT('billing')]: 'success',
        [CONTEXT('worker')]: 'failure',
      });
    });
    expect(history(commit(2), 'billing')).toEqual(['pending', 'success']);
    const last = github.statuses.filter(({ context }) => context === CONTEXT('billing')).at(-1);
    expect(last).toMatchObject({
      repositoryId: 501,
      description: 'Deployed billing to production',
    });
    expect(last?.targetUrl).toMatch(
      new RegExp(`/orgs/.*/applications/${applications['billing'] ?? ''}/deployments/${billing}$`),
    );
    // Nothing of why it failed, anywhere GitHub shows.
    expect(JSON.stringify(github.statuses)).not.toMatch(/secret|pull failed/);
    const events = await auditLog().findMany({
      where: { targetId: billing, action: { startsWith: 'deployment.commit_status' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(
      events.map(({ action, metadata }) => [action, (metadata as { state: string }).state]),
    ).toEqual([
      ['deployment.commit_status_shown', 'pending'],
      ['deployment.commit_status_shown', 'success'],
    ]);
  });

  it('does not leave a cancelled deployment pending', async () => {
    await push(3);
    // Shown as pending first: the cancellation is what changes it.
    await eventually(() => {
      expect(Object.values(shown(commit(3)))).toEqual(['pending', 'pending']);
    });
    for (const name of ['billing', 'worker']) {
      const { id } = await deployment(name);
      await fixture
        .post(
          `${fixture.environment}/applications/${applications[name] ?? ''}/deployments/${id}/cancel`,
          'owner',
          {},
        )
        .expect(200);
    }
    await eventually(() => {
      expect(shown(commit(3))).toEqual({
        [CONTEXT('billing')]: 'error',
        [CONTEXT('worker')]: 'error',
      });
    });
  });

  it('never fails nor delays a deployment when GitHub does not answer, and shows it later', async () => {
    await settled();
    github.intercept = (_method, path) =>
      path.includes('/statuses/') ? new Response('busy', { status: 502 }) : undefined;
    await push(4);
    await drive('billing');
    await drive('worker');
    expect((await deployment('billing')).state).toBe('succeeded');
    await settled();
    expect(shown(commit(4))).toEqual({});
    github.intercept = null;
    const waiting = await admin.query<{ id: string }>(
      "SELECT id FROM external_operations WHERE kind = 'commit_status' AND state = 'pending' ORDER BY id",
    );
    expect(waiting.rows).toHaveLength(4);
    // Recovery takes them up, the ones that began as `pending` first: each shows the state of now.
    for (const { id } of waiting.rows)
      await fixture.app.get(ExternalOperations).run(fixture.organizationId, id);
    expect(history(commit(4), 'billing')).toEqual(['success', 'success']);
    expect(shown(commit(4))[CONTEXT('worker')]).toBe('success');
  });

  it('takes an App without the permission as it is', async () => {
    delete github.app().permissions['statuses'];
    await push(5);
    await drive('billing');
    const { id, state } = await deployment('billing');
    expect(state).toBe('succeeded');
    await vi.waitFor(
      async () => {
        const events = await auditLog().findMany({
          where: { targetId: id, action: 'deployment.commit_status_not_shown' },
        });
        expect(events).toHaveLength(2);
      },
      { timeout: 15_000, interval: 100 },
    );
    expect(shown(commit(5))).toEqual({});
    const left = await admin.query(
      "SELECT 1 FROM external_operations WHERE kind = 'commit_status' AND ended_at IS NULL AND application_id = $1",
      [applications['billing']],
    );
    expect(left.rowCount).toBe(0);
  });
});
