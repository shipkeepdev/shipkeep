import type { StepOutcome } from '../../deployments/domain/pipeline';
import { untrackedContainers } from '../../deployments/domain/untracked-containers';
import type { ActionReason } from '../../fleet/domain/agent-action';

import {
  CLEARING_STEPS,
  type LastTest,
  nextTestDue,
  noRoom,
  planClearing,
  planTest,
  RESTORE_TEST_REASONS,
  restoreTestLevel,
  scratchName,
  scratchSize,
  TEST_STEPS,
  testDue,
  testReasonText,
} from './restore-test';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GiB = 2 ** 30;
const ID = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const at = new Date('2026-12-21T03:02:00Z');
const after = (ms: number, from = at) => new Date(+from + ms);

describe('a restore test of a backup (ADR 0038, section 7)', () => {
  const ok = (tables?: number): StepOutcome => ({
    state: 'succeeded',
    endedAt: at,
    ...(tables === undefined ? {} : { tables }),
  });
  const refused = (reason: ActionReason, endedAt = at): StepOutcome => ({
    state: 'compensated',
    reason,
    endedAt,
  });
  /** The steps up to `last`, done. */
  const until = (last: (typeof TEST_STEPS)[number]) =>
    Object.fromEntries(TEST_STEPS.slice(0, TEST_STEPS.indexOf(last)).map((step) => [step, ok()]));
  const plan = (
    steps: Readonly<Record<string, StepOutcome>>,
    {
      expectedTables = 12,
      now = at,
      server = { seenAt: at },
    }: { expectedTables?: number | null; now?: Date; server?: { seenAt: Date } | null } = {},
  ) =>
    planTest(
      {
        test: { createdAt: at, expectedTables },
        server: server ?? undefined,
        steps: new Map(Object.entries(steps)),
      },
      now,
    );

  it('asks one step after the other, the removal first', () => {
    const asked: string[] = [];
    const steps: Record<string, StepOutcome> = {};
    for (let decision = plan(steps); decision.kind === 'ask'; decision = plan(steps)) {
      asked.push(decision.key);
      for (const state of ['queued', 'pending', 'running', 'compensating'] as const)
        expect(plan({ ...steps, [decision.key]: { state } })).toEqual({ kind: 'wait' });
      steps[decision.key] = ok(decision.step === 'restore' ? 12 : undefined);
    }
    expect(asked).toEqual([...TEST_STEPS]);
    expect(asked[0]).toBe('probe');
  });

  it('passes when as many tables came back as were recorded, and says both otherwise', () => {
    const restored = (tables?: number) => ({ ...until('restore'), restore: ok(tables) });
    const end = { kind: 'end', left: true };
    expect(plan(restored(12))).toEqual({ ...end, state: 'passed', reason: null, foundTables: 12 });
    expect(plan(restored(0), { expectedTables: 0 })).toMatchObject({
      state: 'passed',
      foundTables: 0,
    });
    for (const tables of [11, 13, 0])
      expect(plan(restored(tables))).toEqual({
        ...end,
        state: 'failed',
        reason: 'tables_differ',
        foundTables: tables,
      });
    expect(plan(restored())).toMatchObject({ state: 'failed', reason: 'not_counted' });
    // Nothing was recorded to compare with: the engine still took all of it.
    for (const tables of [3, undefined])
      expect(plan(restored(tables), { expectedTables: null })).toMatchObject({
        state: 'passed',
        foundTables: tables ?? null,
      });
  });

  it('blames the backup for what is wrong with it, and for nothing else', () => {
    const restoring = (reason: ActionReason) =>
      plan({ ...until('restore'), restore: refused(reason) });
    for (const reason of [
      'restore_failed',
      'restore_denied',
      'archive_missing',
      'archive_replaced',
      'archive_damaged',
      'storage_refused',
      'storage_unreachable',
      'storage_untrusted',
      'storage_address_refused',
    ] as const)
      expect(restoring(reason), reason).toMatchObject({ state: 'failed', reason, left: true });
    for (const [answered, reason] of [
      ['out_of_memory', 'out_of_memory'],
      ['disk_full', 'no_disk'],
      ['copy_interrupted', 'interrupted'],
      ['deadline_exceeded', 'interrupted'],
      ['copy_running', 'not_run'],
      ['database_not_empty', 'not_run'],
      ['transfer_unsigned', 'not_run'],
      ['action_failed', 'not_run'],
      ['unknown', 'not_run'],
    ] as const)
      expect(restoring(answered), answered).toMatchObject({ state: 'skipped', reason, left: true });
  });

  it('is skipped when its scratch database cannot be made', () => {
    const at = (step: (typeof TEST_STEPS)[number], reason: ActionReason) =>
      plan({ ...until(step), [step]: refused(reason) });
    // Before its volume was asked for, there is nothing to remove.
    expect(at('probe', 'invalid_input')).toEqual({
      kind: 'end',
      state: 'skipped',
      reason: 'agent_outdated',
      foundTables: null,
      left: false,
    });
    expect(at('probe', 'action_failed')).toMatchObject({ reason: 'not_run', left: false });
    expect(at('pull', 'registry_unreachable')).toMatchObject({
      reason: 'image_not_pulled',
      left: false,
    });
    expect(at('pull', 'disk_full')).toMatchObject({ reason: 'no_disk', left: false });
    for (const step of ['volume', 'create', 'start', 'configure'] as const) {
      expect(at(step, 'action_failed'), step).toMatchObject({
        state: 'skipped',
        reason: 'not_run',
        left: true,
      });
      // What would be the backup's fault in a restore is not, before one.
      expect(at(step, 'storage_refused'), step).toMatchObject({ state: 'skipped' });
    }
    expect(at('volume', 'scratch_refused')).toMatchObject({ state: 'skipped', left: true });
  });

  it('gives the engine ten minutes to accept connections', () => {
    const steps = until('configure');
    const early = { ...steps, configure: refused('database_not_ready') };
    expect(plan(early, { now: after(5_000) })).toEqual({ kind: 'wait' });
    expect(plan(early, { now: after(16_000) })).toMatchObject({
      kind: 'ask',
      key: 'configure:r2',
    });
    const again = { ...early, 'configure:r2': ok() };
    expect(plan(again, { now: after(16_000) })).toMatchObject({ kind: 'ask', key: 'restore' });
    const late = { ...early, 'configure:r2': refused('database_not_ready', after(11 * MINUTE)) };
    expect(plan(late, { now: after(11 * MINUTE) })).toMatchObject({
      state: 'skipped',
      reason: 'engine_not_started',
    });
  });

  it('gives up a server that went away, and says nothing of the backup', () => {
    const restoring = { ...until('restore'), restore: { state: 'running' } as const };
    const gone = { state: 'skipped', reason: 'server_unreachable', left: true };
    expect(plan(restoring, { now: after(59 * MINUTE) })).toEqual({ kind: 'wait' });
    expect(plan(restoring, { now: after(HOUR) })).toMatchObject(gone);
    // As long as it takes, when the server is there.
    const server = { seenAt: after(10 * HOUR) };
    expect(plan(restoring, { now: after(10 * HOUR), server })).toEqual({ kind: 'wait' });
    expect(plan({ ...until('create'), create: { state: 'expired' } })).toMatchObject(gone);
    expect(plan(restoring, { server: null })).toMatchObject({
      state: 'skipped',
      reason: 'server_removed',
      left: false,
    });
  });

  it('removes what it made until nothing is left', () => {
    const steps: Record<string, StepOutcome> = {};
    const clear = (now = at, reachable = true) =>
      planClearing(new Map(Object.entries(steps)), reachable, now);
    for (const step of CLEARING_STEPS) {
      expect(clear()).toEqual({ kind: 'ask', step, key: step });
      expect(clear(at, false)).toEqual({ kind: 'later', seconds: 3600 });
      steps[step] = { state: 'running' };
      expect(clear()).toEqual({ kind: 'wait' });
      steps[step] = refused('copy_running');
      expect(clear(after(MINUTE))).toEqual({ kind: 'later', seconds: 240 });
      expect(clear(after(5 * MINUTE))).toEqual({ kind: 'ask', step, key: `${step}:r2` });
      // Each refusal doubles the wait, up to a day.
      for (let round = 2; round < 12; round++)
        steps[`${step}:r${String(round)}`] = refused('unknown');
      expect(clear(after(23 * HOUR))).toEqual({ kind: 'later', seconds: 3600 });
      expect(clear(after(DAY))).toEqual({ kind: 'ask', step, key: `${step}:r12` });
      steps[`${step}:r12`] = ok();
    }
    expect(clear()).toEqual({ kind: 'cleared' });
    expect(clear(at, false)).toEqual({ kind: 'cleared' });
  });

  it('leaves a volume of that name which is no scratch volume', () => {
    const steps = { stop: ok(), remove: ok(), erase: refused('scratch_refused') };
    expect(planClearing(new Map(Object.entries(steps)), true, at)).toEqual({ kind: 'cleared' });
  });

  it('takes little room: one processor, 1 GiB, and the disk that the data takes', () => {
    const large = { cpuMillis: 8000, memoryBytes: 64 * GiB, diskBytes: 500 * GiB };
    const least = (memoryBytes: number, diskBytes = 0) => ({ memoryBytes, diskBytes });
    expect(scratchSize(large, 3 * GiB, least(GiB / 4))).toEqual({
      cpuMillis: 1000,
      memoryBytes: GiB,
      diskBytes: 4 * GiB,
    });
    const small = { cpuMillis: 250, memoryBytes: GiB / 4, diskBytes: GiB };
    expect(scratchSize(small, GiB, least(GiB / 4))).toEqual(small);
    expect(scratchSize(small, null, least(GiB / 2))).toEqual({ ...small, memoryBytes: GiB / 2 });
    expect(scratchSize(large, null, least(2 * GiB))).toMatchObject({
      memoryBytes: 2 * GiB,
      diskBytes: 500 * GiB,
    });
    // One that loads its data in memory, from a file.
    expect(scratchSize(large, 3 * GiB, least(64 * GiB, 7 * GiB))).toMatchObject({
      memoryBytes: 64 * GiB,
      diskBytes: 7 * GiB,
    });
    expect(
      (['cpu', 'memory', 'disk', 'volume_over_size', 'not_ready'] as const).map(noRoom),
    ).toEqual(['no_cpu', 'no_memory', 'no_disk', 'no_disk', 'server_unavailable']);
  });

  it('has a name that no application and no other container has', () => {
    const name = scratchName(ID);
    expect(name).toBe('sk-test-0123456789ab');
    const container = {
      name,
      containerId: 'a'.repeat(64),
      state: 'running',
      observedAt: at,
    } as const;
    const application = { id: ID, name: 'x', projectId: ID, environmentId: ID, deploying: false };
    expect(untrackedContainers([container], [application])).toEqual([]);
  });

  it('says every reason in words', () => {
    for (const reason of RESTORE_TEST_REASONS)
      expect(testReasonText(reason)).toMatch(/^[A-Z].*\.$/);
  });
});

describe('when a backup is tested', () => {
  const daily = { cron: '0 3 * * *', restoreTestsSince: at };
  const tested = (backupAt: Date, changes: Partial<LastTest> = {}): LastTest => ({
    backupAt,
    actionId: ID,
    endedAt: backupAt,
    ...changes,
  });

  it('is a week after the last one, whatever a backup waited for', () => {
    expect(testDue(null, at)).toBe(true);
    const last = tested(at);
    expect(testDue(last, after(6 * DAY))).toBe(false);
    expect(testDue(last, after(7 * DAY))).toBe(true);
    // The last one had waited half an hour for a restart, this one did not.
    expect(testDue(tested(after(30 * MINUTE)), after(7 * DAY))).toBe(true);
    // A clock since set back must not keep it waiting.
    expect(testDue(tested(after(400 * DAY)), at)).toBe(true);
  });

  it('is the next backup when the last test read nothing, not while it runs', () => {
    const unread = { actionId: null };
    expect(testDue(tested(at, unread), after(DAY))).toBe(true);
    expect(testDue(tested(at, { ...unread, endedAt: null }), after(DAY))).toBe(false);
  });

  it('is told beforehand, with the time of the backup it follows', () => {
    const next = (last: LastTest | null, now: Date) => nextTestDue(daily, last, now)?.toISOString();
    expect(next(null, at)).toBe('2026-12-22T03:00:00.000Z');
    const last = tested(new Date('2026-12-21T03:00:01Z'));
    expect(next(last, at)).toBe('2026-12-28T03:00:00.000Z');
    expect(next(last, after(8 * DAY))).toBe('2026-12-30T03:00:00.000Z');
    expect(next(tested(at, { actionId: null }), at)).toBe('2026-12-22T03:00:00.000Z');
    // The day it says is the day that backup is tested.
    expect(testDue(last, new Date('2026-12-28T03:00:01Z'))).toBe(true);
    expect(testDue(last, new Date('2026-12-27T03:00:01Z'))).toBe(false);
    expect(nextTestDue({ ...daily, cron: '0 3 1 * *' }, last, at)?.toISOString()).toBe(
      '2027-01-01T03:00:00.000Z',
    );
    expect(nextTestDue({ ...daily, restoreTestsSince: null }, last, at)).toBeNull();
  });
});

describe('how the tests of a database stand', () => {
  const since = new Date('2026-12-01T12:00:00Z');
  const schedule = { cron: '0 3 * * *', restoreTestsSince: since };
  const level = (now: Date, lastPassedAt: Date | null, failing = false) =>
    restoreTestLevel(schedule, { lastPassedAt, failing }, now);
  const day = (n: number) => after(n * DAY, since);

  it('is late once two were due and none passed, however many were skipped', () => {
    expect(level(day(1), null)).toBe('pending');
    expect(level(day(7), null)).toBe('pending');
    expect(level(day(9), null)).toBe('late');
    expect(level(day(10), day(1))).toBe('current');
    expect(level(day(14), day(1))).toBe('current');
    expect(level(day(17), day(1))).toBe('late');
  });

  it('is failed until one passes again, and off without a schedule or its tests', () => {
    expect(level(day(3), day(1), true)).toBe('failed');
    const sofar = { lastPassedAt: day(1), failing: false };
    expect(restoreTestLevel(null, sofar, day(2))).toBe('off');
    expect(restoreTestLevel({ ...schedule, restoreTestsSince: null }, sofar, day(2))).toBe('off');
  });

  it('starts again when the tests do: an old one proves nothing, and is not late at once', () => {
    const again = { ...schedule, restoreTestsSince: day(100) };
    const old = { lastPassedAt: day(1), failing: false };
    expect(restoreTestLevel(again, old, day(101))).toBe('pending');
    expect(restoreTestLevel(again, old, day(110))).toBe('late');
  });

  it('follows a schedule that comes round less often than every week', () => {
    const monthly = { cron: '0 3 1 * *', restoreTestsSince: since };
    const passed = { lastPassedAt: new Date('2027-01-01T03:10:00Z'), failing: false };
    expect(restoreTestLevel(monthly, passed, new Date('2027-02-20T00:00:00Z'))).toBe('current');
    expect(restoreTestLevel(monthly, passed, new Date('2027-03-01T04:00:00Z'))).toBe('late');
  });
});
