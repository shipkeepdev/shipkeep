import { FR } from '../ui/fr';

import { type Backup, type Database } from './database-api';
import { BACKUP, DATABASE, RESTORE_TEST } from './database-view.spec-helpers';
import { OF_MONGODB, OF_REDIS, TEST_REASONS, testedState, testsView } from './restore-test-view';

const NOW = Date.parse('2026-12-19T12:00:00Z');
type Tests = Database['backup']['restoreTests'];
const tests = (over: Partial<Tests>): Tests => ({
  ...DATABASE.backup.restoreTests,
  enabled: true,
  ...over,
});

describe('restore tests (ADR 0038, section 7)', () => {
  it('say how they stand by the level the control plane gives, in French too', () => {
    const passed = '2026-12-16T12:00:00Z';
    for (const [over, text, grave] of [
      [{ level: 'off', enabled: false }, 'off', undefined],
      [{ level: 'pending' }, 'every week, no test has ended yet', undefined],
      [
        { level: 'pending', nextAt: '2026-12-20T02:00:00Z' },
        'every week, the next test comes with the backup of {at}',
        undefined,
      ],
      [
        { level: 'current', lastPassedAt: passed },
        'every week, the last test passed {age}',
        undefined,
      ],
      [{ level: 'late' }, 'every week, but no test has passed lately', true],
      [{ level: 'failed' }, 'every week, and the last backup tested would not come back', true],
    ] as const) {
      const view = testsView(tests(over), NOW);
      expect(view.t).toBe(text);
      expect(view.grave).toBe(grave);
      expect(FR[view.t], view.t).toBeTruthy();
    }
    expect(testsView(tests({ level: 'current', lastPassedAt: passed }), NOW).age).toEqual({
      t: '{n} d ago',
      values: { n: 3 },
    });
  });

  it.each([
    ['redis', 'keys', OF_REDIS],
    ['mongodb', 'collections', OF_MONGODB],
  ] as const)(
    'counts what %s holds as its %s, where the others have tables',
    (engine, what, words) => {
      const backup = { ...BACKUP, engine };
      const alone = {
        ...RESTORE_TEST,
        state: 'passed',
        reason: null,
        expectedTables: null,
      } as const;
      expect(testedState({ ...backup, restoreTest: alone })?.note).toContain(`How many ${what}`);
      expect(testedState({ ...BACKUP, restoreTest: alone })?.note).toContain('How many tables');
      for (const reason of ['tables_differ', 'not_counted'] as const) {
        const last = { ...RESTORE_TEST, state: 'failed', reason } as const;
        expect(testedState({ ...backup, restoreTest: last })?.why).toContain(what);
        const level = tests({ level: 'failed', last });
        expect(testsView(level, NOW, engine).why).toContain(what);
        expect(testsView(level, NOW).why).toBe(TEST_REASONS.get(reason));
      }
      for (const [text, own] of words) {
        expect(FR[text], text).toBeTruthy();
        expect(FR[own], own).toBeTruthy();
      }
    },
  );

  it('tells why the last one was skipped, without calling the backup bad', () => {
    const last = { ...RESTORE_TEST, state: 'skipped', reason: 'no_disk' } as const;
    const view = testsView(
      tests({ level: 'current', lastPassedAt: '2026-12-16T12:00:00Z', last }),
      NOW,
    );
    expect(view.grave).toBeUndefined();
    expect(view.skipped).toBe(TEST_REASONS.get('no_disk'));
    expect(view.why).toBeUndefined();
    // The last test did not run, so the one that passed is not called the last test.
    expect(view.t).toBe('every week, the last one that passed is {n} d old');
    expect(view.values).toEqual({ n: 3 });
    expect(FR[view.t]).toBe('chaque semaine, le dernier réussi date de {n} j');
    // A reason of a later version: still not run.
    const odd = { ...last, reason: 'odd' as 'not_run' };
    const later = testsView(
      tests({ level: 'current', lastPassedAt: '2026-12-16T12:00:00Z', last: odd }),
      NOW,
    );
    expect(later.t).toBe(view.t);
    expect(later.skipped).toBe(TEST_REASONS.get('not_run'));
    expect(testedState({ ...BACKUP, restoreTest: last })).toBeNull();
    // One that passed has no reason to give.
    expect(testsView(tests({ level: 'current', last: RESTORE_TEST }), NOW).why).toBeUndefined();
  });

  it('never gives why a test was skipped as what is wrong with a backup', () => {
    const skipped = { ...RESTORE_TEST, state: 'skipped', reason: 'no_memory' } as const;
    const failed = { ...RESTORE_TEST, state: 'failed', reason: 'archive_damaged' } as const;
    // An earlier one failed, and the server had no room for the next.
    const after = testsView(tests({ level: 'failed', last: skipped }), NOW);
    expect(after.why).toBeUndefined();
    expect(after.skipped).toBe(TEST_REASONS.get('no_memory'));
    const view = testsView(tests({ level: 'failed', last: failed }), NOW);
    expect(view.why).toBe(TEST_REASONS.get('archive_damaged'));
    expect(view.skipped).toBeUndefined();
  });

  it('mark a backup once it was restored, or would not be', () => {
    const of = (over: Partial<NonNullable<Backup['restoreTest']>>) =>
      testedState({ ...BACKUP, restoreTest: { ...RESTORE_TEST, ...over } });
    expect(testedState(BACKUP)).toBeNull();
    expect(of({})?.label).toBe('encrypted, verified');
    expect(of({ state: 'running', endedAt: null })?.label).toBe('encrypted, being tested');
    const failed = of({ state: 'failed', reason: 'archive_missing' });
    expect(failed).toMatchObject({
      label: 'would not come back',
      why: 'The archive is not in the bucket any more.',
    });
    // A reason of a later version: still a failure.
    expect(of({ state: 'failed', reason: 'odd' as 'not_run' })?.why).toBeTruthy();
    for (const label of ['encrypted, verified', 'encrypted, being tested', 'would not come back'])
      expect(FR[label], label).toBeTruthy();
    // Nothing was compared: it came back, and nobody knows with how many tables.
    expect(of({ expectedTables: null })?.note).toBe(
      'It came back. How many tables it should have was not recorded, so nothing was compared.',
    );
    expect(FR[of({ expectedTables: null })?.note ?? '']).toBeTruthy();
  });

  it('gives every reason in French', () => {
    for (const [code, text] of TEST_REASONS) expect(FR[text], code).toBeTruthy();
    expect(FR['The test of this backup failed.']).toBeTruthy();
  });
});
