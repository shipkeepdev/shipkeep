import type { StepOutcome } from '../../deployments/domain/pipeline';

import {
  type DatabaseUser,
  planRotation,
  type RotationContext,
  rotationProblem,
} from './database-rotation';

const AT = new Date('2026-12-19T12:00:00Z');
const at = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
const user = (name: string, overrides: Partial<DatabaseUser> = {}): DatabaseUser => ({
  id: `id-${name}`,
  name,
  replicasSince: at(-60),
  deploying: false,
  redeploy: null,
  ...overrides,
});
const context = (
  overrides: Partial<Omit<RotationContext, 'steps'>> & {
    steps?: Record<string, Partial<StepOutcome>>;
  } = {},
): RotationContext => ({
  startedAt: AT,
  cuts: false,
  replaces: false,
  logins: { pending: false, givenFrom: at(1), old: true },
  users: [],
  refused: new Map(),
  ...overrides,
  steps: new Map(
    Object.entries(overrides.steps ?? { configure: {} }).map(([key, outcome]) => [
      key,
      { state: 'succeeded', ...outcome },
    ]),
  ),
});
const failed = { state: 'failed', reason: null } as const;

describe('the rotation of a password (ADR 0038, section 4)', () => {
  it('has the engine accept both passwords before any application gets the new one', () => {
    const logins = { pending: true, givenFrom: at(-600), old: false };
    const users = [user('web')];
    expect(planRotation(context({ steps: {}, logins, users }), at(0))).toEqual({
      kind: 'ask',
      key: 'configure',
      logins: 'all',
    });
    const working = { configure: { state: 'running' } } as const;
    expect(planRotation(context({ steps: working, logins, users }), at(0))).toEqual({
      kind: 'wait',
    });
    expect(planRotation(context({ logins, users }), at(1))).toEqual({ kind: 'give' });
  });

  it('deploys each application that runs with the old one again, and waits for all', () => {
    const users = [
      user('web'),
      // Placed since the new one is given: it has it.
      user('fresh', { replicasSince: at(2) }),
      // A deployment is under way: its end says what its containers have.
      user('busy', { deploying: true }),
      user('done', { replicasSince: at(3), redeploy: { startedAt: at(2), error: null } }),
      user('starting', { replicasSince: null, deploying: true }),
    ];
    expect(planRotation(context({ users }), at(4))).toEqual({
      kind: 'deploy',
      applications: ['id-web'],
    });
    const asked = users.map((one) => (one.name === 'web' ? { ...one, deploying: true } : one));
    expect(planRotation(context({ users: asked }), at(4))).toEqual({ kind: 'wait' });
  });

  it('removes the old one once no container has it', () => {
    const users = [user('web', { replicasSince: at(3) })];
    expect(planRotation(context({ users }), at(4))).toEqual({
      kind: 'ask',
      key: 'retire:configure',
      logins: 'current',
    });
    expect(
      planRotation(context({ users, steps: { configure: {}, 'retire:configure': {} } }), at(5)),
    ).toEqual({
      kind: 'retired',
    });
    // Nobody refers to the database: nothing to deploy.
    expect(planRotation(context(), at(4))).toMatchObject({ key: 'retire:configure' });
    const logins = { pending: false, givenFrom: at(1), old: false };
    expect(planRotation(context({ users, logins }), at(5))).toEqual({
      kind: 'settle',
      failure: null,
    });
  });

  it('keeps the old one while an application could not be deployed again, and names it', () => {
    const users = [
      user('web', { redeploy: { startedAt: at(2), error: 'No node can run it.' } }),
      user('api'),
      user('good', { replicasSince: at(3) }),
    ];
    // What was asked by an earlier rotation is asked again.
    const before = [user('web', { redeploy: { startedAt: at(-5), error: 'x' } })];
    expect(planRotation(context({ users: before }), at(4))).toMatchObject({ kind: 'deploy' });
    const refused = new Map([
      ['id-api', { reason: 'maintenance', message: 'It is in maintenance.' } as const],
    ]);
    expect(planRotation(context({ users, refused }), at(4))).toEqual({
      kind: 'settle',
      problem: {
        code: 'applications_left',
        applications: [
          { name: 'web', reason: 'deployment_failed' },
          { name: 'api', reason: 'maintenance' },
        ],
        detail: null,
      },
      failure:
        'The previous password still works, since these applications use it: web (No node can run it.), api (It is in maintenance.). Deploy them, then rotate again to remove it.',
    });
  });

  it('waits for the end of a backup where both exclude each other, and gives it up after a leak', () => {
    const logins = { pending: true, givenFrom: at(-600), old: false };
    const during = { underway: true, endedAt: at(-60) };
    const over = { underway: false, endedAt: at(300) };
    const steps = {};
    // Five hours of it are no reason to fail.
    expect(planRotation(context({ steps, logins, copy: during }), at(299))).toEqual({
      kind: 'wait',
    });
    expect(planRotation(context({ steps, logins, copy: during, cuts: true }), at(0))).toEqual({
      kind: 'give_up_copy',
    });
    expect(planRotation(context({ steps, logins, copy: over }), at(300))).toMatchObject({
      key: 'configure',
    });
    // One that began just before: its server says so, and is asked again after it.
    const refused = {
      configure: { state: 'failed', reason: 'copy_running', endedAt: at(1) },
    } as const;
    const asked = { steps: refused, logins };
    expect(planRotation(context({ ...asked, copy: during }), at(60))).toEqual({ kind: 'wait' });
    expect(
      planRotation(context({ ...asked, copy: { underway: false, endedAt: at(60) } }), at(61)),
    ).toEqual({
      kind: 'ask',
      key: 'configure:r2',
      logins: 'all',
    });
    // Ten minutes after the end of the last one, it is the server that is wrong.
    expect(
      planRotation(context({ ...asked, copy: { underway: false, endedAt: at(60) } }), at(71)),
    ).toMatchObject({ kind: 'settle', problem: { code: 'password_not_set' } });
    // The old password goes after a backup too, and what was done stays done meanwhile.
    expect(planRotation(context({ copy: during }), at(4))).toEqual({ kind: 'wait' });
    expect(planRotation(context({ copy: over }), at(301))).toMatchObject({
      key: 'retire:configure',
    });
    const users = [user('web')];
    expect(planRotation(context({ copy: during, users }), at(4))).toMatchObject({ kind: 'deploy' });
  });

  it('changes nothing when the engine does not take the new one', () => {
    const logins = { pending: true, givenFrom: at(-600), old: false };
    expect(planRotation(context({ logins, steps: { configure: failed } }), at(1))).toEqual({
      kind: 'settle',
      problem: {
        code: 'password_not_set',
        applications: [],
        // As a failed start says it, for who reads the code alone.
        detail: "The database's login was not set.",
      },
      failure: expect.stringMatching(/^The new password was not set/) as string,
    });
    // Nor does the old one go when its removal is refused.
    expect(
      planRotation(context({ steps: { configure: {}, 'retire:configure': failed } }), at(4)),
    ).toEqual({
      kind: 'settle',
      problem: {
        code: 'old_password_kept',
        applications: [],
        detail: "The database's login was not set.",
      },
      failure: expect.stringMatching(/^The previous password was not removed/) as string,
    });
  });

  it('asks an engine that is not ready again, as a start does', () => {
    const logins = { pending: true, givenFrom: at(-600), old: false };
    const configure = { state: 'failed', reason: 'database_not_ready', endedAt: at(1) } as const;
    const later = new Date(at(1).getTime() + 15_000);
    expect(planRotation(context({ logins, steps: { configure } }), at(1))).toEqual({
      kind: 'wait',
    });
    expect(planRotation(context({ logins, steps: { configure } }), later)).toEqual({
      kind: 'ask',
      key: 'configure:r2',
      logins: 'all',
    });
    expect(planRotation(context({ logins, steps: { configure } }), at(10))).toMatchObject({
      kind: 'settle',
    });
  });

  it('after a leak, does not say that the old one works when nobody knows', () => {
    const logins = { pending: true, givenFrom: at(-600), old: false };
    expect(
      planRotation(context({ cuts: true, logins, steps: { configure: failed } }), at(1)),
    ).toMatchObject({ problem: { code: 'password_unknown' } });
  });

  it('after a leak, asks nothing while the server still works for the rotation it replaced', () => {
    const logins = { pending: true, givenFrom: at(-600), old: false };
    const replacing = { cuts: true, steps: {}, logins };
    expect(planRotation(context({ ...replacing, replaces: true }), at(0))).toEqual({
      kind: 'wait',
    });
    expect(planRotation(context(replacing), at(0))).toMatchObject({ logins: 'newest' });
  });

  it('after a leak, removes the old one first and then deploys', () => {
    const logins = { pending: true, givenFrom: at(-600), old: false };
    const users = [user('web')];
    expect(planRotation(context({ cuts: true, steps: {}, logins, users }), at(0))).toEqual({
      kind: 'ask',
      key: 'configure',
      logins: 'newest',
    });
    const given = { pending: false, givenFrom: at(1), old: false };
    expect(planRotation(context({ cuts: true, logins: given, users }), at(2))).toMatchObject({
      kind: 'deploy',
    });
    const stuck = [user('web', { redeploy: { startedAt: at(2), error: 'It failed.' } })];
    expect(planRotation(context({ cuts: true, logins: given, users: stuck }), at(4))).toEqual({
      kind: 'settle',
      problem: {
        code: 'applications_cut',
        applications: [{ name: 'web', reason: 'deployment_failed' }],
        detail: null,
      },
      failure:
        'The previous password no longer works, and these applications still use it: web (It failed.). Deploy them.',
    });
  });
});

it('reads a stored problem back, and nothing that it does not know', () => {
  const problem = {
    code: 'applications_left',
    applications: [{ name: 'web', reason: 'quota' }],
    detail: null,
  };
  expect(rotationProblem(JSON.parse(JSON.stringify(problem)))).toEqual(problem);
  // Of a later release: the sentence beside it still says what happened.
  expect(rotationProblem({ ...problem, code: 'moved' })).toBeNull();
  expect(
    rotationProblem({ ...problem, applications: [{ name: 'web', reason: 'moved' }, 1, null] }),
  ).toMatchObject({ applications: [{ name: 'web', reason: 'other' }] });
  for (const value of [null, 'x', []]) expect(rotationProblem(value)).toBeNull();
});
