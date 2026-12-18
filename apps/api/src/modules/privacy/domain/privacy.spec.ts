import {
  DELETION_GRACE_MS,
  EXPORT_INTERVAL_MS,
  exportRetryAfterSeconds,
  purgeOutcome,
  purgeTime,
} from './privacy';

const NOW = new Date('2026-12-18T20:00:00Z');

describe('deletion grace period', () => {
  it('purges seven days after the request, longer than a nightly backup interval', () => {
    expect(purgeTime(NOW).toISOString()).toBe('2026-12-25T20:00:00.000Z');
    expect(DELETION_GRACE_MS).toBeGreaterThan(24 * 3600 * 1000);
  });
});

describe('export interval', () => {
  it('allows the first export and one an hour after the last', () => {
    expect(exportRetryAfterSeconds(null, NOW)).toBe(0);
    expect(exportRetryAfterSeconds(new Date(NOW.getTime() - EXPORT_INTERVAL_MS), NOW)).toBe(0);
  });

  it('says how long to wait within the hour, rounded up', () => {
    expect(exportRetryAfterSeconds(new Date(NOW.getTime() - 1), NOW)).toBe(3600);
    expect(exportRetryAfterSeconds(new Date(NOW.getTime() - 59 * 60_000 - 500), NOW)).toBe(60);
  });

  it('never waits longer than the interval for a last export ahead of the clock', () => {
    expect(exportRetryAfterSeconds(new Date(NOW.getTime() + 3_600_000 * 5), NOW)).toBe(3600);
  });
});

describe('purge outcome', () => {
  it('reads a purge and each reason to wait', () => {
    expect(purgeOutcome({ purged: true, memberships: 2 })).toEqual({ purged: true });
    for (const reason of [
      'account_sole_owner',
      'organization_deleting',
      'organization_has_servers',
    ])
      expect(purgeOutcome({ purged: false, reason, organizations: ['a'] })).toEqual({
        purged: false,
        reason,
        organizations: ['a'],
      });
  });

  it.each([
    ['nothing', null],
    ['an array', []],
    ['an unknown reason', { purged: false, reason: 'later', organizations: [] }],
    ['no reason', { purged: false }],
    [
      'organizations that are not ids',
      { purged: false, reason: 'account_sole_owner', organizations: [1] },
    ],
    ['a purged flag that is not a boolean', { purged: 'true' }],
  ])('refuses %s', (_, value) => {
    expect(purgeOutcome(value)).toBeUndefined();
  });
});
