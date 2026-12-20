import { ConflictError } from '@shipkeep/domain';

import {
  backupCron,
  backupKeep,
  backupLevel,
  nextDue,
  ranJustNow,
  skipReason,
  skipText,
} from './backup-schedule';

const NOW = new Date('2026-12-19T12:00:00Z');
const at = (text: string) => new Date(text);
const HOUR = 3_600_000;
const ago = (ms: number) => new Date(+NOW - ms);

describe('when a schedule is due', () => {
  it('reads its five fields in UTC, strictly after a time', () => {
    expect(nextDue('0 3 * * *', NOW)).toEqual(at('2026-12-20T03:00:00Z'));
    expect(nextDue('0 3 * * *', at('2026-12-20T03:00:00Z'))).toEqual(at('2026-12-21T03:00:00Z'));
    expect(nextDue('30 1 * * MON-FRI', at('2026-12-18T12:00:00Z'))).toEqual(
      at('2026-12-21T01:30:00Z'),
    );
  });

  it('does not move when the clocks of a country change', () => {
    const zone = process.env['TZ'];
    try {
      for (const name of ['Europe/Paris', 'America/New_York', 'Australia/Lord_Howe']) {
        process.env['TZ'] = name;
        // Nights on which 02:30 comes twice, or never, in one of them.
        for (const night of [
          '2027-03-28',
          '2027-10-31',
          '2027-03-14',
          '2027-11-07',
          '2027-04-04',
        ]) {
          const first = nextDue('30 2 * * *', at(`${night}T00:00:00Z`));
          expect(first, `${name} ${night}`).toEqual(at(`${night}T02:30:00Z`));
          expect(+nextDue('30 2 * * *', first) - +first, `${name} ${night}`).toBe(24 * HOUR);
        }
      }
    } finally {
      if (zone === undefined) Reflect.deleteProperty(process.env, 'TZ');
      else process.env['TZ'] = zone;
    }
  });
});

describe('the time of a schedule, as it is given', () => {
  it('is stored in one form', () => {
    expect(backupCron('  0  3 * *  * ', NOW)).toBe('0 3 * * *');
    expect(backupCron('0 3 * jan-mar mon,wed', NOW)).toBe('0 3 * JAN-MAR MON,WED');
    for (const cron of ['*/15 * * * *', '0,30 */2 1-15 * *', '0 0 1 1 *', '5/20 * * * *'])
      expect(backupCron(cron, NOW)).toBe(cron);
  });

  it('is refused when it is not five plain fields, or never comes', () => {
    for (const cron of [
      '',
      '* * * *',
      '0 0 3 * * *',
      '@daily',
      'H 3 * * *',
      '0 3 L * *',
      '0 3 * * 1#2',
      '0 3 ? * *',
      '60 3 * * *',
      '0 24 * * *',
      '0 3 0 * *',
      '0 3 * 13 *',
      '0 3 * * 9',
      '0 3 30 2 *',
      '0 3 * FOO *',
      '5-1 3 * * *',
      '0 3 * * *\n* * * * *',
      '0 3 * * *; DROP TABLE backups',
      'FREQ=DAILY',
      `${'1,'.repeat(70)}1 3 * * *`,
      '0\t3 * * *',
    ])
      expect(() => backupCron(cron, NOW), cron).toThrow(
        expect.objectContaining({ code: 'invalid_backup_schedule' }),
      );
  });

  it('is refused more often than every 15 minutes, and less than once a year', () => {
    // The last one: 23:55, then 00:05.
    for (const cron of ['* * * * *', '*/14 * * * *', '0,10 3 * * *', '5,55 23,0 * * *'])
      expect(() => backupCron(cron, NOW), cron).toThrow(/at most every 15 minutes/);
    expect(backupCron('5,50 23,0 * * *', NOW)).toBe('5,50 23,0 * * *');
    expect(() => backupCron('0 3 29 2 *', NOW)).toThrow(/within a year/);
  });

  it('is judged in a moment, however rare or impossible its days', () => {
    const started = performance.now();
    for (const cron of ['0 0 29 2 *', '0 0 31 2,4,6,9,11 *', '0 0 30 2 *', '59 23 31 12 *'])
      try {
        backupCron(cron, NOW);
      } catch {
        // Refused, or not: only the time counts here.
      }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('keeps 14 backups unless told otherwise', () => {
    expect(backupKeep(undefined)).toBe(14);
    expect(backupKeep(1)).toBe(1);
    for (const keep of [0, -1, 366, 1.5, Number.NaN])
      expect(() => backupKeep(keep), String(keep)).toThrow(
        expect.objectContaining({ code: 'invalid_backup_keep' }),
      );
  });
});

describe('a run that comes twice', () => {
  it('is one, and a clock set back or forward stops nothing', () => {
    expect(ranJustNow({ lastRunAt: null }, NOW)).toBe(false);
    expect(ranJustNow({ lastRunAt: ago(0) }, NOW)).toBe(true);
    expect(ranJustNow({ lastRunAt: ago(5 * 60_000) }, NOW)).toBe(true);
    expect(ranJustNow({ lastRunAt: ago(15 * 60_000) }, NOW)).toBe(false);
    // A second between this machine's clock and the one that sent the run.
    expect(ranJustNow({ lastRunAt: ago(-1000) }, NOW)).toBe(true);
    expect(ranJustNow({ lastRunAt: ago(-HOUR) }, NOW)).toBe(false);
    expect(ranJustNow({ lastRunAt: at('2031-01-01T00:00:00Z') }, NOW)).toBe(false);
  });
});

describe('why a run was skipped', () => {
  it('is a refusal that a person would get, and nothing else', () => {
    expect(skipReason(new ConflictError('backup_running', 'x'))).toBe('backup_running');
    expect(skipText('backup_running')).toMatch(/still under way/);
    for (const error of [new ConflictError('other', 'x'), new Error('backup_running'), undefined])
      expect(skipReason(error)).toBeUndefined();
  });
});

describe('how the backups of a database stand', () => {
  const daily = (setAt: Date) => ({ cron: '0 3 * * *', setAt });
  const old = at('2026-11-01T00:00:00Z');

  it('is late once two due times passed since the last good one', () => {
    // Today's at 03:00 and yesterday's were due.
    for (const [last, level] of [
      ['2026-12-19T03:05:00Z', 'current'],
      ['2026-12-18T03:05:00Z', 'current'],
      ['2026-12-18T02:59:00Z', 'late'],
      ['2026-12-17T03:05:00Z', 'late'],
    ] as const)
      expect(backupLevel(at(last), daily(old), NOW), last).toBe(level);
    // An interval is the schedule's own: from Friday to Monday, none was due.
    const weekdays = { cron: '0 3 * * 1-5', setAt: old };
    const friday = at('2026-12-18T03:05:00Z');
    expect(backupLevel(friday, weekdays, at('2026-12-21T02:00:00Z'))).toBe('current');
    expect(backupLevel(friday, weekdays, at('2026-12-22T03:00:00Z'))).toBe('late');
  });

  it('is never until then when there is none, and late after', () => {
    expect(backupLevel(null, daily(at('2026-12-18T12:00:00Z')), NOW)).toBe('never');
    expect(backupLevel(null, daily(at('2026-12-17T12:00:00Z')), NOW)).toBe('late');
    expect(backupLevel(null, null, NOW)).toBe('never');
    expect(backupLevel(old, null, NOW)).toBe('unscheduled');
  });

  it('does not trust a date in the future', () => {
    expect(backupLevel(at('2027-12-19T00:00:00Z'), daily(old), NOW)).toBe('late');
    expect(backupLevel(new Date(+NOW + 1000), daily(old), NOW)).toBe('current');
  });
});
