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

  it.each([
    ['pull', { state: 'failed', reason: 'registry_unreachable' }, /could not reach the registry/],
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
    // Ready on a later try.
    expect(planDatabase(context('creating', { ...steps, 'configure:r2': {} }), later(11))).toEqual({
      kind: 'settle',
      failure: null,
    });
  });
});
