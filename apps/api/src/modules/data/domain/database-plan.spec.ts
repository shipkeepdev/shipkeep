import type { StepOutcome } from '../../deployments/domain/pipeline';

import type { DatabaseState } from './database';
import { type DatabaseContext, planDatabase } from './database-plan';

const AT = new Date('2026-12-19T12:00:00Z');
const RUN = ['network', 'pull', 'volume', 'stop', 'remove', 'create', 'start', 'configure'];

function context(
  state: DatabaseState,
  steps: Record<string, Partial<StepOutcome>> = {},
  extra: Partial<DatabaseContext> = {},
): DatabaseContext {
  return {
    state,
    restoresWhole: true,
    startedAt: AT,
    steps: new Map(
      Object.entries(steps).map(([step, outcome]) => [step, { state: 'succeeded', ...outcome }]),
    ),
    ...extra,
  };
}

/** Every step asked for, when each one succeeds as soon as it is asked. */
function run(state: DatabaseState): string[] {
  const asked: string[] = [];
  for (;;) {
    const decision = planDatabase(
      context(state, Object.fromEntries(asked.map((step) => [step, {}]))),
      AT,
    );
    if (decision.kind !== 'ask') {
      expect(decision).toEqual({ kind: 'settle', failure: null });
      return asked;
    }
    asked.push(decision.key);
  }
}

describe('the steps of a database (ADR 0038)', () => {
  it('creates, starts and restarts alike, one step at a time', () => {
    // Whatever was left on the server, the container is made again on the same volume. It stops
    // first, in its own time: two on the same data would corrupt it.
    for (const state of ['creating', 'starting', 'restarting'] as const)
      expect(run(state)).toEqual(RUN);
  });

  it('are none on a server that cannot run the engine, which is said at once', () => {
    const why = 'The server edge-1 runs a kernel it does not start on.';
    const sure = { unfit: { why, sure: true } };
    for (const state of ['creating', 'starting', 'restarting', 'restoring'] as const)
      expect(planDatabase(context(state, {}, sure), AT), state).toEqual({
        kind: 'settle',
        failure: why,
      });
    // Nothing of the update was done: the database is as it was.
    expect(planDatabase(context('updating', {}, sure), AT)).toEqual({
      kind: 'settle',
      failure: null,
      undone: why,
    });
    // It is stopped all the same, and an operation that has begun goes on to its own end.
    expect(planDatabase(context('stopping', {}, sure), AT)).toMatchObject({ step: 'stop' });
    expect(planDatabase(context('starting', { network: {} }, sure), AT)).toMatchObject({
      kind: 'ask',
      step: 'pull',
    });
  });

  it('say why the engine did not answer, when its server may be the reason', () => {
    const why = 'The server edge-1 runs a kernel it does not start on.';
    const doubt = { unfit: { why, sure: false } };
    expect(planDatabase(context('starting', {}, doubt), AT)).toMatchObject({ kind: 'ask' });
    const started = Object.fromEntries(RUN.slice(0, -1).map((step) => [step, { endedAt: AT }]));
    const configure = { state: 'failed', reason: 'database_not_ready', endedAt: AT } as const;
    const late = new Date(+AT + 10 * 60_000);
    expect(planDatabase(context('starting', { ...started, configure }, doubt), late)).toEqual({
      kind: 'settle',
      failure: `The database did not accept connections within 10 minutes. ${why}`,
    });
  });

  describe('of an update to a newer image of its version', () => {
    const before = (step: string) =>
      Object.fromEntries(RUN.slice(0, RUN.indexOf(step)).map((name) => [name, {}]));
    const refused = { state: 'failed', reason: null } as const;

    it('are those of a restart, with the newer image', () => {
      expect(run('updating')).toEqual(RUN);
      expect(planDatabase(context('updating', before('create')), AT)).toEqual({
        kind: 'ask',
        step: 'create',
        key: 'create',
      });
    });

    it('end at once when the server cannot have the image: nothing was stopped', () => {
      for (const step of ['network', 'pull', 'volume'])
        expect(planDatabase(context('updating', { ...before(step), [step]: refused }), AT)).toEqual(
          { kind: 'settle', failure: null, undone: expect.any(String) as string },
        );
    });

    it('bring the previous image back when the newer one does not run', () => {
      for (const step of ['stop', 'remove', 'create', 'start', 'configure']) {
        const steps: Record<string, Partial<StepOutcome>> = { ...before(step), [step]: refused };
        const asked: string[] = [];
        for (;;) {
          const decision = planDatabase(context('updating', steps), AT);
          if (decision.kind !== 'ask') {
            expect(decision).toEqual({
              kind: 'settle',
              failure: null,
              undone: expect.any(String) as string,
            });
            break;
          }
          expect(decision.previous).toBe(true);
          asked.push(decision.key);
          steps[decision.key] = {};
        }
        // Its image and its volume are on the server already.
        expect(asked).toEqual([
          'back:stop',
          'back:remove',
          'back:create',
          'back:start',
          'back:configure',
        ]);
      }
    });

    it('give each of the two its ten minutes to accept connections, from its start', () => {
      const notReady = { state: 'failed', reason: 'database_not_ready' } as const;
      const at = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
      // The image took 25 minutes to pull.
      const started = { ...before('start'), start: { endedAt: at(25) }, configure: notReady };
      expect(planDatabase(context('updating', started), at(34))).toMatchObject({
        key: 'configure:r2',
      });
      expect(planDatabase(context('updating', started), at(35))).toMatchObject({
        key: 'back:stop',
        previous: true,
      });
      // The database runs again: nobody has to start it.
      const steps = { 'back:stop': {}, 'back:remove': {}, 'back:create': {}, 'back:start': {} };
      expect(
        planDatabase(context('updating', { ...started, ...steps, 'back:configure': {} }), at(36)),
      ).toEqual({
        kind: 'settle',
        failure: null,
        undone: 'The newer version did not accept connections within 10 minutes.',
      });
      const back = {
        ...started,
        'back:stop': {},
        'back:remove': {},
        'back:create': {},
        'back:start': { endedAt: at(36) },
        'back:configure': notReady,
      };
      expect(planDatabase(context('updating', back), at(45))).toMatchObject({
        key: 'back:configure:r2',
        previous: true,
      });
      expect(planDatabase(context('updating', back), at(46))).toEqual({
        kind: 'settle',
        failure: expect.stringMatching(
          /10 minutes.* The previous version did not come back either: .*10 minutes/,
        ) as string,
      });
    });
  });

  describe('of a resize', () => {
    const done = (...steps: string[]) => Object.fromEntries(steps.map((name) => [name, {}]));
    const refused = { state: 'failed', reason: 'action_failed' } as const;

    it('are those of a restart, and nothing is undone before the container stops', () => {
      expect(run('resizing')).toEqual(RUN);
      expect(
        planDatabase(context('resizing', { ...done('network', 'pull'), volume: refused }), AT),
      ).toEqual({ kind: 'settle', failure: null, undone: expect.any(String) as string });
      const why = 'The server edge-1 runs a kernel it does not start on.';
      expect(planDatabase(context('resizing', {}, { unfit: { why, sure: true } }), AT)).toEqual({
        kind: 'settle',
        failure: null,
        undone: why,
      });
    });

    it('bring the previous limits back when the new container does not run', () => {
      const before = done('network', 'pull', 'volume', 'stop', 'remove', 'create');
      expect(planDatabase(context('resizing', { ...before, start: refused }), AT)).toEqual({
        kind: 'ask',
        step: 'stop',
        key: 'back:stop',
        previous: true,
      });
      const notReady = { state: 'failed', reason: 'database_not_ready' } as const;
      const late = new Date(+AT + 10 * 60_000);
      const started = { ...before, start: { endedAt: AT }, configure: notReady };
      const back = done('back:stop', 'back:remove', 'back:create', 'back:start');
      expect(
        planDatabase(context('resizing', { ...started, ...back, 'back:configure': {} }), late),
      ).toEqual({
        kind: 'settle',
        failure: null,
        undone: 'With its new limits, the database did not accept connections within 10 minutes.',
      });
      expect(
        planDatabase(
          context('resizing', {
            ...before,
            start: refused,
            'back:stop': {},
            'back:remove': refused,
          }),
          AT,
        ),
      ).toEqual({
        kind: 'settle',
        failure: expect.stringMatching(
          /^The container was not started.* The database did not come back with its previous limits either: The previous container/,
        ) as string,
      });
    });
  });

  it('says that a volume its server lost takes the data with it', () => {
    expect(
      planDatabase(
        context('starting', {
          network: {},
          pull: {},
          volume: { state: 'failed', reason: 'volume_missing' },
        }),
        AT,
      ),
    ).toEqual({
      kind: 'settle',
      failure: expect.stringMatching(
        /no longer has the volume of this database.*Nothing was started/,
      ) as string,
    });
  });

  it('only stops the container to stop the database', () => {
    expect(run('stopping')).toEqual(['stop']);
  });

  it('asks nothing once the operation has ended', () => {
    for (const state of ['running', 'stopped', 'failed'] as const)
      expect(planDatabase(context(state), AT)).toEqual({ kind: 'done' });
  });

  it('waits while the server works', () => {
    for (const state of ['queued', 'pending', 'running', 'compensating'] as const)
      expect(planDatabase(context('creating', { network: { state } }), AT)).toEqual({
        kind: 'wait',
      });
  });

  it('waits for its server to hold the set that names its network, ten minutes at most', () => {
    const routed = { subnet: '10.216.8.0/27', address: '10.216.8.2' };
    const waiting = { routed: { ...routed, named: false, waitedOut: false } };
    expect(planDatabase(context('creating', {}, waiting), AT)).toEqual({ kind: 'wait' });
    expect(
      planDatabase(
        context('creating', {}, { routed: { ...routed, named: false, waitedOut: true } }),
        AT,
      ),
    ).toMatchObject({
      kind: 'settle',
      failure: expect.stringMatching(/private network/) as string,
    });
    expect(
      planDatabase(context('creating', {}, { routed: { ...routed, named: true } }), AT),
    ).toEqual({ kind: 'ask', step: 'network', key: 'network' });
    // Stopping needs no network.
    expect(planDatabase(context('stopping', {}, waiting), AT)).toMatchObject({ step: 'stop' });
  });

  describe('of a restore into a new database', () => {
    const made = Object.fromEntries(RUN.map((step) => [step, {}]));
    const restoring = (restore: Partial<StepOutcome>, extra: Partial<DatabaseContext> = {}) =>
      context('restoring', { ...made, restore }, extra);

    it('are those of a creation, then the restore, once the login is set', () => {
      expect(run('restoring')).toEqual([...RUN, 'restore']);
    });

    it('keep the volume when the server says that nothing of the backup is in it', () => {
      // A restore is one transaction: one that was refused, or cut, changed nothing.
      for (const reason of [
        'archive_missing',
        'archive_damaged',
        'restore_failed',
        'storage_refused',
        'transfer_unsigned',
      ] as const)
        expect(planDatabase(restoring({ state: 'failed', reason }), AT)).toEqual({
          kind: 'settle',
          failure: expect.stringMatching(/^The backup was not restored: /) as string,
        });
      const refused = { state: 'failed', reason: 'disk_full' } as const;
      expect(
        planDatabase(context('restoring', { network: {}, pull: refused }), AT),
      ).not.toHaveProperty('soiled');
    });

    it('leave the volume behind when part of the backup may be in it', () => {
      for (const outcome of [
        { state: 'failed', reason: 'copy_interrupted' },
        { state: 'failed', reason: 'database_not_empty' },
        // Another restore of it goes on.
        { state: 'failed', reason: 'copy_running' },
        { state: 'failed', reason: null },
        { state: 'expired' },
      ] as const)
        expect(planDatabase(restoring(outcome), AT)).toMatchObject({
          kind: 'settle',
          failure: expect.any(String) as string,
          soiled: true,
        });
    });

    it('leave the volume behind after any failure where a restore is no single transaction', () => {
      const part = (outcome: Partial<StepOutcome>) =>
        planDatabase(restoring(outcome, { restoresWhole: false }), AT);
      for (const reason of ['restore_failed', 'archive_damaged', 'storage_refused', null] as const)
        expect(part({ state: 'failed', reason })).toMatchObject({ kind: 'settle', soiled: true });
      expect(part({})).toEqual({ kind: 'settle', failure: null });
      // Nothing of the backup came before the restore itself.
      const steps = { network: {}, pull: { state: 'failed', reason: 'disk_full' } } as const;
      expect(
        planDatabase(context('restoring', steps, { restoresWhole: false }), AT),
      ).not.toHaveProperty('soiled');
    });

    it('end when the server has been away for an hour, and not before', () => {
      const at = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
      const away = (serverSeenAt: Date | null) => restoring({ state: 'running' }, { serverSeenAt });
      expect(planDatabase(away(at(100)), at(159))).toEqual({ kind: 'wait' });
      expect(planDatabase(away(at(100)), at(160))).toEqual({
        kind: 'settle',
        failure: expect.stringMatching(/stopped answering/) as string,
        soiled: true,
      });
      // Counted from the operation when the server was last seen before it.
      expect(planDatabase(away(null), at(59))).toEqual({ kind: 'wait' });
    });
  });

  it.each([
    ['pull', { state: 'failed', reason: 'registry_unreachable' }, /could not reach the registry/],
    ['pull', { state: 'compensated', reason: 'registry_rate_limited' }, /reached the limit/],
    ['pull', { state: 'compensated', reason: 'registry_unavailable' }, /an error of its own/],
    ['pull', { state: 'failed', reason: 'disk_full' }, /its disk is full/],
    [
      'create',
      { state: 'failed', reason: 'container_name_taken' },
      /another container already has its name/,
    ],
    ['volume', { state: 'expired' }, /did not answer in time/],
    ['start', { state: 'failed', reason: null }, /The container was not started/],
    [
      'configure',
      { state: 'failed', reason: 'database_missing' },
      /does not exist in its container/,
    ],
  ] as const)('ends in words when %s ends as %j', (step, outcome, words) => {
    const before = Object.fromEntries(RUN.slice(0, RUN.indexOf(step)).map((name) => [name, {}]));
    expect(planDatabase(context('starting', { ...before, [step]: outcome }), AT)).toEqual({
      kind: 'settle',
      failure: expect.stringMatching(words) as string,
    });
  });

  it('asks a database that is not ready again, for ten minutes', () => {
    const ready = Object.fromEntries(RUN.slice(0, -1).map((step) => [step, {}]));
    const refused = { state: 'failed', reason: 'database_not_ready' } as const;
    const later = (minutes: number) => new Date(AT.getTime() + minutes * 60_000);
    const steps = { ...ready, configure: refused };
    expect(planDatabase(context('creating', steps), later(1))).toEqual({
      kind: 'ask',
      step: 'configure',
      key: 'configure:r2',
    });
    expect(
      planDatabase(context('creating', { ...steps, 'configure:r2': refused }), later(9)),
    ).toMatchObject({ key: 'configure:r3' });
    expect(
      planDatabase(context('creating', { ...steps, 'configure:r2': refused }), later(10)),
    ).toEqual({
      kind: 'settle',
      failure: expect.stringMatching(/did not accept connections within 10 minutes/) as string,
    });
    // An engine that stops as soon as it starts is refused at once: its server has a rest before
    // the next try, where each answer would otherwise ask again.
    const answered = { ...ready, configure: { ...refused, endedAt: later(1) } };
    const seconds = (count: number) => new Date(later(1).getTime() + count * 1000);
    expect(planDatabase(context('creating', answered), seconds(14))).toEqual({ kind: 'wait' });
    expect(planDatabase(context('creating', answered), seconds(15))).toMatchObject({
      key: 'configure:r2',
    });
    // Ready on a later try.
    expect(planDatabase(context('creating', { ...steps, 'configure:r2': {} }), later(11))).toEqual({
      kind: 'settle',
      failure: null,
    });
  });
});
