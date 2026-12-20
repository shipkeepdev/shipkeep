import { ServiceUnavailableException } from '@nestjs/common';
import { type DeploymentState, InvalidInputError } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import type { AppConfig } from '../../../platform/config/app-config';
import { memoryOperations } from '../../../testing/memory-operations';
import type { RepositorySource } from '../../apps/application/ports';
import type { CommitStatus } from '../domain/commit-status';

import { CommitStatuses } from './commit-statuses';
import type { CommitDeployment, CommitStatusStore } from './ports';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const id = (n: number) => `0190f5a8-7b1c-7e2d-8f3a-${String(n).padStart(12, '0')}`;
const COMMIT = 'a'.repeat(40);

/** An application's deployments, and a GitHub that keeps what it receives, in its order. */
function world() {
  const deployments = new Map<string, CommitDeployment>();
  const received: CommitStatus[] = [];
  const locations: unknown[] = [];
  let answer: (status: CommitStatus) => Promise<boolean> = () => Promise.resolve(true);
  const store: CommitStatusStore = {
    deployment: (_organizationId, deploymentId) => Promise.resolve(deployments.get(deploymentId)),
    name: (_organizationId, deploymentId, context) => {
      const found = deployments.get(deploymentId);
      if (found) deployments.set(deploymentId, { ...found, context });
      return Promise.resolve(context);
    },
    newest: (_organizationId, of) =>
      Promise.resolve(
        [...deployments.values()]
          .filter((each) => each.context === of.context && each.commitSha === of.commitSha)
          .sort((a, b) => b.deploymentId.localeCompare(a.deploymentId))
          .at(0),
      ),
  };
  const memory = memoryOperations();
  const statuses = new CommitStatuses(
    store,
    { runTenant: (_organizationId, work) => work() },
    {
      showStatus: async (_organizationId: string, location: unknown, status: CommitStatus) => {
        locations.push(location);
        const shown = await answer(status);
        if (shown) received.push(status);
        return shown;
      },
    } as unknown as RepositorySource,
    memory.operations,
    { get: () => 'https://cp.example.com/' } as unknown as AppConfig,
  );
  statuses.onModuleInit();
  const deploy = (n: number, state: DeploymentState, overrides: Partial<CommitDeployment> = {}) =>
    deployments.set(id(n), {
      deploymentId: id(n),
      applicationId: id(1000),
      projectId: id(1001),
      environmentId: id(1002),
      trigger: 'webhook',
      plan: {},
      commitSha: COMMIT,
      context: deployments.get(id(n))?.context ?? null,
      names: { project: 'shop', environment: 'production', application: 'billing' },
      installationId: 77,
      repositoryId: 501,
      ...overrides,
      state,
    });
  return {
    statuses,
    deployments,
    deploy,
    received,
    locations,
    memory,
    states: () => received.map(({ state }) => state),
    audited: () =>
      memory.events.map(({ type, payload }) => [type, payload['state'] ?? payload['code']]),
    answers: (next: typeof answer) => {
      answer = next;
    },
  };
}

describe('showing a deployment on its commit (#845)', () => {
  it('shows pending, then how it ended, with a link to the deployment', async () => {
    const w = world();
    w.deploy(1, 'queued');
    await w.statuses.show(ORG, id(1));
    w.deploy(1, 'succeeded');
    await w.statuses.show(ORG, id(1));
    expect(w.received).toEqual([
      {
        commitSha: COMMIT,
        state: 'pending',
        context: 'shipkeep/shop/production/billing',
        description: 'Deploying billing to production',
        url: `https://cp.example.com/orgs/${ORG}/projects/${id(1001)}/environments/${id(1002)}/applications/${id(1000)}/deployments/${id(1)}`,
      },
      expect.objectContaining({ state: 'success', description: 'Deployed billing to production' }),
    ]);
    expect(w.audited()).toEqual([
      ['deployment.commit_status_shown', 'pending'],
      ['deployment.commit_status_shown', 'success'],
    ]);
  });

  it('shows nothing for a deployment of no commit, or that runs the same release again', async () => {
    const w = world();
    w.deploy(1, 'queued', { trigger: 'rotation' });
    w.deploy(2, 'queued', { plan: { stop: true } });
    for (const n of [1, 2, 3]) await w.statuses.show(ORG, id(n));
    expect(w.received).toEqual([]);
    expect(w.memory.rows.size).toBe(0);
  });

  it('ends with the current state when two attempts arrive in the wrong order', async () => {
    const w = world();
    w.deploy(1, 'queued');
    // GitHub takes the first status slowly: the deployment ends, and shows it, meanwhile.
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    w.answers(async () => {
      if (!first) return true;
      first = false;
      await slow;
      return true;
    });
    const pending = w.statuses.show(ORG, id(1));
    await vi.waitFor(() => {
      expect(first).toBe(false);
    });
    w.deploy(1, 'failed');
    await w.statuses.show(ORG, id(1));
    expect(w.states()).toEqual(['failure']);
    release();
    await pending;
    // `pending` arrived last, so it was corrected: GitHub shows the last one it receives.
    expect(w.states()).toEqual(['failure', 'pending', 'failure']);
  });

  it('shows the newest deployment of the commit, whichever asked', async () => {
    const w = world();
    w.deploy(1, 'queued');
    await w.statuses.show(ORG, id(1));
    w.deploy(1, 'failed');
    // Deployed again before the failure was shown.
    w.deploy(2, 'queued');
    await w.statuses.show(ORG, id(2));
    await w.statuses.show(ORG, id(1));
    expect(w.states()).toEqual(['pending', 'pending', 'pending']);
    expect(w.received.at(-1)?.url).toContain(id(2));
    w.deploy(2, 'succeeded');
    await w.statuses.show(ORG, id(2));
    expect(w.states().at(-1)).toBe('success');
  });

  it('ends under the name it began with, though its project was renamed meanwhile', async () => {
    const w = world();
    w.deploy(1, 'queued');
    await w.statuses.show(ORG, id(1));
    const renamed = { project: 'store', environment: 'live', application: 'billing' };
    w.deploy(1, 'cancelled', { names: renamed });
    await w.statuses.show(ORG, id(1));
    expect(w.received.map(({ context, state }) => [context, state])).toEqual([
      ['shipkeep/shop/production/billing', 'pending'],
      ['shipkeep/shop/production/billing', 'error'],
    ]);
  });

  it('leaves what GitHub does not answer to recovery, which shows the state of then', async () => {
    const w = world();
    w.deploy(1, 'queued');
    w.answers(() => Promise.reject(new ServiceUnavailableException('GitHub could not be reached')));
    // Never an error for whoever asked: a deployment is not GitHub's business.
    await expect(w.statuses.show(ORG, id(1))).resolves.toBeUndefined();
    const [operation] = [...w.memory.rows.values()];
    expect(operation).toMatchObject({ state: 'pending', attempts: 1, claimedUntil: null });
    expect(w.memory.scheduled).toEqual([operation.id]);
    w.deploy(1, 'succeeded');
    w.answers(() => Promise.resolve(true));
    await w.memory.operations.run(ORG, operation.id);
    expect(w.states()).toEqual(['success']);
  });

  it('takes a refusal for an answer: not an error, and not tried again', async () => {
    const w = world();
    w.deploy(1, 'queued');
    // The App may not write statuses there.
    w.answers(() => Promise.resolve(false));
    await w.statuses.show(ORG, id(1));
    // Its installation is gone.
    w.answers(() =>
      Promise.reject(
        new InvalidInputError('github_installation_unavailable', 'The App is not installed there.'),
      ),
    );
    await w.statuses.show(ORG, id(1));
    expect([...w.memory.rows.values()].map(({ state }) => state)).toEqual([
      'completed',
      'completed',
    ]);
    expect(w.audited()).toEqual([
      ['deployment.commit_status_not_shown', 'github_status_refused'],
      ['deployment.commit_status_not_shown', 'github_installation_unavailable'],
    ]);
  });

  it('shows the state recorded once the application is deleted', async () => {
    const w = world();
    w.deploy(1, 'queued');
    await w.statuses.show(ORG, id(1));
    w.deploy(1, 'succeeded');
    w.answers(() => Promise.reject(new ServiceUnavailableException()));
    await w.statuses.show(ORG, id(1));
    w.deployments.clear();
    w.answers(() => Promise.resolve(true));
    const last = [...w.memory.rows.values()].at(-1);
    await w.memory.operations.run(ORG, last?.id ?? '');
    expect(w.states()).toEqual(['pending', 'success']);
    expect(w.locations.at(-1)).toEqual({ installationId: 77, repositoryId: 501 });
  });

  it('says nothing of why a deployment failed, in the text or the audit', async () => {
    const w = world();
    w.deploy(1, 'failed', { error: 'DATABASE_URL=postgres://secret' } as Partial<CommitDeployment>);
    await w.statuses.show(ORG, id(1));
    expect(w.received.at(0)?.description).toBe('Could not deploy billing to production');
    expect(
      JSON.stringify([w.received, w.memory.events, [...w.memory.rows.values()]]),
    ).not.toContain('secret');
  });
});
