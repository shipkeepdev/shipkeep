import type { StepOutcome } from '../../deployments/domain/pipeline';

import {
  type DatabaseFollower,
  planBeside,
  planEviction,
  planRedeploy,
  planSwitch,
  type Replaced,
} from './database-switch';

const AT = new Date('2026-12-19T12:00:00Z');
const at = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
const RUN = ['network', 'pull', 'volume', 'stop', 'remove', 'create', 'start', 'configure'];
const BACK = ['back:stop', 'back:remove', 'back:create', 'back:start', 'back:configure'];
const REFUSED = { state: 'failed', reason: null } as const;
type Steps = Record<string, Partial<StepOutcome>>;
const outcomes = (steps: Steps): Map<string, StepOutcome> =>
  new Map(Object.entries(steps).map(([key, outcome]) => [key, { state: 'succeeded', ...outcome }]));

describe('a restore beside the database it will replace (ADR 0038, section 7)', () => {
  /** Every step asked when each one succeeds but those of `steps`, and how it ends. */
  function run(steps: Steps = {}) {
    const asked: string[] = [];
    const all: Steps = {};
    for (;;) {
      const decision = planBeside({ startedAt: AT, restoresWhole: true, steps: outcomes(all) }, AT);
      if (decision.kind !== 'ask') return { asked, decision };
      asked.push(decision.key);
      all[decision.key] = steps[decision.key] ?? {};
    }
  }

  it('fills a volume through a container of its own, which then goes', () => {
    expect(run()).toEqual({
      asked: [...RUN, 'restore', 'close:stop', 'close:remove'],
      decision: { kind: 'switch' },
    });
  });

  it('changes nothing of the database when any of its steps fails', () => {
    for (const step of [...RUN, 'restore', 'close:stop', 'close:remove'])
      expect(run({ [step]: REFUSED }).decision, step).toMatchObject({
        kind: 'fail',
        failure: expect.any(String) as string,
      });
    // Never switched to while an engine may still write there.
    expect(run({ 'close:stop': { state: 'expired' } }).decision.kind).toBe('fail');
  });
});

describe('the switch to the restored volume', () => {
  const replaced: Replaced = { ran: true, sameServer: true, server: 'answers' };
  const plan = (steps: Steps, changes: Partial<Replaced> = {}, removed = false, now = AT) =>
    planSwitch(
      {
        startedAt: AT,
        steps: outcomes(steps),
        removed,
        replaced: { ...replaced, ...changes },
      },
      now,
    );
  /** Every step asked, those on the previous container marked, and how it ends. */
  function run(steps: Steps = {}, changes: Partial<Replaced> = {}, removed = false) {
    const asked: string[] = [];
    const all: Steps = {};
    for (;;) {
      const decision = plan(all, changes, removed);
      if (decision.kind !== 'ask') return { asked, decision };
      expect(decision.previous, decision.key).toBe(
        /^(old|back):/.test(decision.key) ? true : undefined,
      );
      asked.push(decision.key);
      all[decision.key] = steps[decision.key] ?? {};
    }
  }

  it('stops the previous container before anything runs on the new volume', () => {
    for (const changes of [{}, { sameServer: false }, { ran: false }])
      expect(run({}, changes)).toEqual({
        asked: ['old:stop', ...RUN],
        decision: { kind: 'done' },
      });
  });

  it('brings the database back as it was, whatever fails', () => {
    for (const step of RUN) {
      const before = ['old:stop', ...RUN.slice(0, RUN.indexOf(step) + 1)];
      // On one server, both answer to the same name: the new one stops first.
      expect(run({ [step]: REFUSED }), step).toEqual({
        asked: [...before, 'undo:stop', ...BACK],
        decision: { kind: 'undone', failure: expect.any(String) as string },
      });
      expect(run({ [step]: REFUSED }, { sameServer: false }), step).toEqual({
        asked: [...before, ...BACK],
        decision: { kind: 'undone', failure: expect.any(String) as string },
      });
    }
    // Its own container did not stop: it is made sure that it runs.
    expect(run({ 'old:stop': REFUSED })).toMatchObject({
      asked: ['old:stop', ...BACK],
      decision: { kind: 'undone' },
    });
    // One that was stopped stays so.
    expect(run({ create: REFUSED }, { ran: false, sameServer: false }).asked.at(-1)).toBe('create');
  });

  it('says both reasons when neither runs', () => {
    for (const step of [...BACK, 'undo:stop'])
      expect(run({ start: REFUSED, [step]: REFUSED }).decision, step).toEqual({
        kind: 'failed',
        failure: expect.stringMatching(/not started.*did not come back either/) as string,
        stays: false,
      });
  });

  it('goes on without a server that is lost, and cannot go back to it', () => {
    for (const server of ['away', 'removed'] as const) {
      const lost = { sameServer: false, server };
      expect(run({}, lost)).toEqual({ asked: RUN, decision: { kind: 'done' } });
      expect(run({ start: REFUSED }, lost).decision).toMatchObject({
        kind: 'failed',
        stays: true,
      });
      // Asked to stop before it went away: nobody waits for its answer.
      expect(plan({ 'old:stop': { state: 'running' } }, lost)).toMatchObject({ step: 'network' });
    }
    // One that is the only server of both is waited for.
    expect(plan({ 'old:stop': { state: 'running' } }, { server: 'away' })).toEqual({
      kind: 'wait',
    });
    // So is one that had stopped the container, when the new one does not run.
    const stopped = { 'old:stop': {}, network: REFUSED };
    expect(plan(stopped, { sameServer: false, server: 'away' })).toMatchObject({
      key: 'back:stop',
      previous: true,
    });
  });

  it('asks nothing of a new server that was removed', () => {
    expect(run({}, { sameServer: false }, true)).toEqual({
      asked: ['old:stop', ...BACK],
      decision: { kind: 'undone', failure: expect.stringMatching(/removed/) as string },
    });
  });

  it('waits ten minutes for the new engine, then for the previous one', () => {
    const started: Steps = { 'old:stop': {} };
    for (const step of RUN) started[step] = {};
    started['start'] = { endedAt: at(5) };
    started['configure'] = { state: 'failed', reason: 'database_not_ready', endedAt: at(6) };
    expect(plan(started, {}, false, at(14))).toMatchObject({ key: 'configure:r2' });
    expect(plan(started, {}, false, at(15))).toMatchObject({ key: 'undo:stop' });
    const back: Steps = { ...started, 'undo:stop': {} };
    for (const step of BACK) back[step] = {};
    // The one that runs again is not to be started by anyone.
    expect(plan(back, {}, false, at(16))).toEqual({
      kind: 'undone',
      failure: 'The restored database did not accept connections within 10 minutes.',
    });
  });
});

describe('the applications of a database that moved', () => {
  const user = (name: string, changes: Partial<DatabaseFollower> = {}): DatabaseFollower => ({
    id: name,
    name,
    reaches: false,
    away: null,
    deploying: false,
    redeploy: null,
    ...changes,
  });
  const plan = (
    users: DatabaseFollower[],
    refused: Parameters<typeof planRedeploy>[0]['refused'] = new Map(),
  ) => planRedeploy({ startedAt: AT, users, refused });
  const done = { startedAt: at(1), error: null };

  it('are deployed again once each, when they do not reach it', () => {
    expect(plan([user('web'), user('near', { reaches: true })])).toEqual({
      kind: 'deploy',
      applications: ['web'],
    });
    // Asked by this restore, under way, then ended: there is nothing more to ask.
    const moving = user('web', { redeploy: done, deploying: true });
    expect(plan([moving])).toEqual({ kind: 'wait' });
    expect(plan([user('web', { reaches: true, redeploy: done })])).toEqual({
      kind: 'settle',
      left: [],
    });
    // The one of an earlier restore does not count.
    const before = { startedAt: at(-1), error: 'It failed.' };
    expect(plan([user('web', { redeploy: before })]).kind).toBe('deploy');
  });

  it('are named with the reason when they do not follow', () => {
    const failed = { startedAt: at(1), error: 'It is not healthy.' };
    const refused = new Map([['held', { reason: 'maintenance' as const, message: 'In it.' }]]);
    expect(
      plan(
        [
          user('web', { redeploy: failed }),
          user('held'),
          // Not even waited for: its deployment cannot end before that server is back.
          user('lost', { away: 'edge-1', deploying: true }),
        ],
        refused,
      ),
    ).toEqual({
      kind: 'settle',
      left: [
        { id: 'web', name: 'web', reason: 'deployment_failed', message: 'It is not healthy.' },
        { id: 'held', name: 'held', reason: 'maintenance', message: 'In it.' },
        {
          id: 'lost',
          name: 'lost',
          reason: 'server_away',
          message: expect.stringMatching(/edge-1, which does not answer/) as string,
        },
      ],
    });
  });
});

describe('a container that nothing uses any more', () => {
  const plan = (steps: Steps, reachable = true, now = AT) =>
    planEviction(outcomes(steps), reachable, now);

  it('stops, then goes, once its server answers', () => {
    expect(plan({}, false)).toEqual({ kind: 'later' });
    expect(plan({})).toEqual({ kind: 'ask', step: 'stop', key: 'stop' });
    expect(plan({ stop: { state: 'queued' } })).toEqual({ kind: 'wait' });
    expect(plan({ stop: {} })).toEqual({ kind: 'ask', step: 'remove', key: 'remove' });
    expect(plan({ stop: {}, remove: {} })).toEqual({ kind: 'gone' });
  });

  it('is asked again when its server refused, or went away meanwhile', () => {
    const expired = { stop: { state: 'expired', endedAt: at(0) } } as const;
    expect(plan(expired, true, at(4))).toEqual({ kind: 'later' });
    expect(plan(expired, true, at(5))).toEqual({ kind: 'ask', step: 'stop', key: 'stop:r2' });
    expect(plan(expired, false, at(60))).toEqual({ kind: 'later' });
    expect(plan({ ...expired, 'stop:r2': {}, remove: REFUSED }, true, at(5))).toEqual({
      kind: 'ask',
      step: 'remove',
      key: 'remove:r2',
    });
  });
});
