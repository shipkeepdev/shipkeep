import { I18n } from '../ui/i18n';
import { FR } from '../ui/fr';
import { TestBed } from '@angular/core/testing';

import {
  ago,
  backupBars,
  backupState,
  cronOf,
  FAILURES,
  isLastGood,
  keptText,
  lastBackup,
  LEVELS,
  placeOf,
  type Plan,
  planOf,
  planText,
  SKIPPED,
} from './backup-view';
import { BACKUP } from './database-view.spec-helpers';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const at = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

describe('how old the last good backup is', () => {
  it('counts in minutes, then hours, then days', () => {
    expect(ago(at(0), NOW)).toEqual({ t: 'just now' });
    expect(ago(at(0.5), NOW)).toEqual({ t: '{n} min ago', values: { n: 30 } });
    expect(ago(at(8.2), NOW)).toEqual({ t: '{n} h ago', values: { n: 8 } });
    expect(ago(at(47), NOW)).toEqual({ t: '{n} h ago', values: { n: 47 } });
    expect(ago(at(75), NOW)).toEqual({ t: '{n} d ago', values: { n: 3 } });
    // A clock that was corrected since: never a negative age.
    expect(ago(at(-5), NOW)).toEqual({ t: 'just now' });
  });

  it('has the color of its level, and says when there is none', () => {
    const of = (level: string, lastSucceededAt: string | null = at(8)) =>
      lastBackup({ level, lastSucceededAt }, NOW);
    expect(of('current')).toMatchObject({ t: '{n} h ago', color: LEVELS.get('current') });
    expect(of('late').color).toBe(LEVELS.get('late'));
    expect(of('late').color).not.toBe(of('current').color);
    expect(of('unscheduled').color).toBeUndefined();
    expect(of('never', null)).toEqual({ t: 'not backed up', dim: true });
    // A level this version does not know: the age, without a judgement.
    expect(of('constructor').color).toBeUndefined();
  });
});

describe('where a backup stands', () => {
  it('says each state in words, and follows those under way', () => {
    const of = (state: string) => backupState({ ...BACKUP, state });
    for (const state of ['starting', 'copying', 'completing', 'waiting', 'cancelling'])
      expect(of(state).underway, state).toBe(true);
    for (const state of ['succeeded', 'failed', 'cancelled'])
      expect(of(state).underway, state).toBe(false);
    expect(of('copying').cancel).toBe(true);
    // Too late to give it up, or already given up.
    expect(of('completing').cancel).toBe(false);
    expect(of('cancelling').cancel).toBe(false);
    expect(of('succeeded')).toMatchObject({
      label: 'stored, encrypted',
      underway: false,
      cancel: false,
    });
    expect(of('constructor')).toMatchObject({ label: 'constructor', underway: false });
  });

  it('gives each reason in words of its own, in French too', () => {
    for (const text of [...FAILURES.values(), ...SKIPPED.values()])
      expect(FR[text], text).toBeTruthy();
    const failed = {
      ...BACKUP,
      state: 'failed',
      failure: { reason: 'storage_full' },
    };
    expect(backupState(failed).why).toBe('There is no space left in the bucket.');
    expect(backupState({ ...failed, failure: { reason: 'new' } }).why).toBe('The backup failed.');
    // What an earlier attempt met no longer matters once the backup is there.
    expect(backupState({ ...failed, state: 'succeeded' }).why).toBeNull();
  });
});

describe('what outlives a database', () => {
  const failed = { ...BACKUP, id: 'b9', state: 'failed' } as const;
  it('counts the good ones alone, and says when there may be more', () => {
    expect(keptText([])).toBeNull();
    expect(keptText([failed])).toBeNull();
    expect(keptText([BACKUP, failed])).toEqual({
      t: '{n} good backup stays in the bucket {bucket}.',
      values: { n: 1, bucket: 'atelier-nord-backups' },
    });
    expect(keptText([BACKUP, BACKUP])?.t).toBe('{n} good backups stay in the bucket {bucket}.');
    const many = keptText([failed, ...Array.from({ length: 99 }, () => BACKUP)]);
    expect(many).toMatchObject({
      t: expect.stringContaining('At least') as string,
      values: { n: 99 },
    });
  });

  it('knows the last good one, which nothing would replace', () => {
    expect(isLastGood(BACKUP, [BACKUP, failed])).toBe(true);
    expect(isLastGood(BACKUP, [BACKUP, { ...BACKUP, id: 'b2' }])).toBe(false);
    expect(isLastGood(failed, [BACKUP, failed])).toBe(false);
  });
});

describe('where backups go', () => {
  it('names the bucket with its folder, and the host', () => {
    const at = (objectKey: string) => placeOf({ ...BACKUP.destination, objectKey });
    expect(at('databases/pg-factures-1/x.dump.age')).toEqual({
      bucket: 's3://atelier-nord-backups',
      host: 's3.fr-par.scw.cloud',
    });
    expect(at('lumen/prod/databases/pg-factures-1/x.dump.age').bucket).toBe(
      's3://atelier-nord-backups/lumen/prod',
    );
  });
});

describe('the last 14 days', () => {
  it('has one bar a day, as high as its largest good backup', () => {
    const size = (hours: number, sizeBytes: number) => ({
      ...BACKUP,
      createdAt: at(hours),
      endedAt: at(hours),
      sizeBytes,
    });
    const bars = backupBars(
      [size(1, 400), size(25, 100), size(26, 200), { ...size(49, 0), state: 'failed' }],
      NOW,
    );
    expect(bars).toHaveLength(14);
    expect(bars.map((bar) => bar.kind)).toEqual([
      ...Array.from({ length: 11 }, () => 'none'),
      'failed',
      'good',
      'last',
    ]);
    expect(bars.at(-1)?.height).toBe(100);
    expect(bars.at(-2)).toMatchObject({ height: 50, sizeBytes: 200 });
    expect(bars.at(-1)?.day).toBe(new Date(NOW).getDate());
  });

  it('counts days by the calendar, also over a clock change', () => {
    vi.stubEnv('TZ', 'Europe/Paris');
    try {
      // Clocks went back on 25 October 2026: that day has 25 hours.
      const now = Date.parse('2026-10-27T12:00:00Z');
      const before = { ...BACKUP, createdAt: '2026-10-20T00:30:00Z', sizeBytes: 100 };
      const after = { ...BACKUP, createdAt: '2026-10-25T23:30:00Z', sizeBytes: 100 };
      const bars = backupBars([after, before], now);
      expect(bars.map(({ day }) => day)).toEqual(Array.from({ length: 14 }, (_, i) => 14 + i));
      expect(bars.filter(({ kind }) => kind !== 'none').map(({ day }) => day)).toEqual([20, 26]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps a small backup visible, and draws nothing without any', () => {
    const tiny = { ...BACKUP, createdAt: at(30), endedAt: at(30), sizeBytes: 1 };
    const big = { ...BACKUP, createdAt: at(1), endedAt: at(1), sizeBytes: 10_000 };
    expect(backupBars([big, tiny], NOW).at(-2)?.height).toBeGreaterThanOrEqual(6);
    expect(backupBars([], NOW).every((bar) => bar.kind === 'none')).toBe(true);
  });
});

describe('a schedule a person chooses', () => {
  it('is written as five fields in UTC, and read back', () => {
    const plans: readonly [Plan, string][] = [
      [{ every: 'day', time: '02:00' }, '0 2 * * *'],
      [{ every: 'week', day: 1, time: '23:45' }, '45 23 * * 1'],
      [{ every: 'hour', time: '00:15' }, '15 * * * *'],
      [{ every: 'other', cron: '0 */6 * * MON-FRI' }, '0 */6 * * MON-FRI'],
    ];
    for (const [plan, cron] of plans) {
      expect(cronOf(plan)).toBe(cron);
      expect(planOf(cron)).toEqual(plan);
    }
    expect(planOf('0 2 * * SUN')).toEqual({ every: 'week', day: 0, time: '02:00' });
    expect(planOf('0 2 * * 7')).toEqual({ every: 'week', day: 0, time: '02:00' });
    // Out of their range: shown as they are, never corrected.
    expect(planOf('99 2 * * *')).toEqual({ every: 'other', cron: '99 2 * * *' });
  });

  it('is said in words, with UTC named', () => {
    const i18n = TestBed.inject(I18n);
    const say = (cron: string) => {
      const { t, values } = planText(cron);
      return i18n.t(t, values);
    };
    i18n.use('en');
    expect(say('0 2 * * *')).toBe('every day at 02:00 UTC');
    expect(say('30 4 * * 1')).toBe('every Monday at 04:30 UTC');
    expect(say('15 * * * *')).toBe('every hour, 15 minutes past');
    expect(say('0 */6 * * *')).toBe('0 */6 * * * (UTC)');
    i18n.use('fr');
    expect(say('0 2 * * *')).toBe('chaque jour à 02:00 UTC');
    expect(say('30 4 * * 1')).toBe('chaque lundi à 04:30 UTC');
    localStorage.removeItem('shipkeep-lang');
  });
});
