import { DEPLOYMENT_STATES } from '@shipkeep/domain';

import {
  commitStatusContext,
  commitStatusDescription,
  commitStatusIntent,
  type CommitStatusIntent,
  commitStatusResult,
  commitStatusState,
  COMMIT_STATUS_STATES,
  deploysItsCommit,
} from './commit-status';

const id = (n: number) => `0190f5a8-7b1c-7e2d-8f3a-${String(n).padStart(12, '0')}`;
const names = { project: 'shop', environment: 'production', application: 'billing' };
const intent: CommitStatusIntent = {
  projectId: id(1),
  environmentId: id(2),
  applicationId: id(3),
  deploymentId: id(4),
  commitSha: 'a'.repeat(40),
  context: 'shipkeep/shop/production/billing',
  state: 'pending',
  names,
  installationId: 77,
  repositoryId: 501,
};

describe('the state of a deployment on its commit (#845)', () => {
  it('is pending until the deployment ends, and never pending after', () => {
    const shown = Object.fromEntries(
      DEPLOYMENT_STATES.map((state) => [state, commitStatusState(state)]),
    );
    expect(shown).toEqual({
      queued: 'pending',
      building: 'pending',
      built: 'pending',
      stopping: 'pending',
      releasing: 'pending',
      scheduling: 'pending',
      starting: 'pending',
      health_checking: 'pending',
      switching: 'pending',
      draining: 'pending',
      succeeded: 'success',
      failed: 'failure',
      cancelled: 'error',
      rolled_back: 'success',
    });
  });

  it('is shown for a push, a person and a rollback, not for what runs the same release again', () => {
    const plan = {};
    for (const trigger of ['manual', 'webhook', 'rollback'] as const)
      expect(deploysItsCommit({ trigger, plan })).toBe(true);
    for (const trigger of ['rotation', 'restore'] as const)
      expect(deploysItsCommit({ trigger, plan })).toBe(false);
    expect(deploysItsCommit({ trigger: 'manual', plan: { stop: true } })).toBe(false);
    expect(deploysItsCommit({ trigger: 'manual', plan: { maintenance: true } })).toBe(false);
  });

  it('has one name per application and environment, within what GitHub takes', () => {
    expect(commitStatusContext(names)).toBe('shipkeep/shop/production/billing');
    const all = new Set(
      [
        names,
        { ...names, project: 'shop-2' },
        { ...names, environment: 'staging' },
        { ...names, application: 'api' },
      ].map(commitStatusContext),
    );
    expect(all.size).toBe(4);
    const longest = {
      project: 'p'.repeat(40),
      environment: 'e'.repeat(40),
      application: 'a'.repeat(40),
    };
    expect(commitStatusContext(longest).length).toBeLessThanOrEqual(160);
    for (const state of COMMIT_STATUS_STATES) {
      const text = commitStatusDescription(state, names);
      expect(text).toContain('billing');
      expect(text).toContain('production');
      expect(commitStatusDescription(state, longest).length).toBeLessThanOrEqual(140);
    }
  });

  it('reads back what it stores, and nothing else', () => {
    expect(commitStatusIntent(intent)).toEqual(intent);
    // What a caller adds never reaches the row.
    expect(commitStatusIntent({ ...intent, error: 'secret reason', token: 'ghs_x' })).toEqual(
      intent,
    );
    for (const bad of [
      null,
      'text',
      [],
      { ...intent, deploymentId: '../x' },
      { ...intent, commitSha: 'main' },
      { ...intent, commitSha: `${'a'.repeat(40)}/../x` },
      { ...intent, context: 'shipkeep/shop' },
      { ...intent, context: `shipkeep/${'x'.repeat(160)}/a/b` },
      { ...intent, state: 'succeeded' },
      { ...intent, names: { ...names, application: '' } },
      { ...intent, installationId: 0 },
      { ...intent, repositoryId: '501' },
    ])
      expect(commitStatusIntent(bad), JSON.stringify(bad)).toBeUndefined();

    const shown = { shown: true, state: 'success', deploymentId: id(4) };
    expect(commitStatusResult(shown)).toEqual(shown);
    const refused = { shown: false, code: 'github_status_refused' };
    expect(commitStatusResult(refused)).toEqual(refused);
    for (const bad of [
      null,
      {},
      { shown: true, state: 'success' },
      { shown: true, state: 'ok', deploymentId: id(4) },
      { shown: false, code: 'GitHub said: no' },
    ])
      expect(commitStatusResult(bad), JSON.stringify(bad)).toBeUndefined();
  });
});
