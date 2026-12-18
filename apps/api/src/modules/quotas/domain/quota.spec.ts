import { isDomainError, RateLimitedError } from '@shipkeep/domain';

import {
  dayWindow,
  effectiveLimits,
  hourWindow,
  isQuotaRefusal,
  MinuteCounters,
  ORGANIZATION_QUOTAS,
  overrideValue,
  ownedLimitValue,
  QuotaExceededError,
  QuotaRateLimitedError,
  reached,
  remaining,
  UNLIMITED,
  utcDay,
} from './quota';

const ORG = '018f0000-0000-7000-8000-000000000001';

describe('quota limits', () => {
  it('keeps the installation default where an organization has no override of its own', () => {
    const defaults = { ...UNLIMITED, servers: 3, deployments: 30 };
    expect(effectiveLimits(defaults, {})).toEqual(defaults);
    expect(effectiveLimits(defaults, { servers: 10, registry: 0 })).toEqual({
      ...defaults,
      servers: 10,
      registry: 0,
    });
    // An override applies even where the installation sets no limit.
    expect(effectiveLimits(UNLIMITED, { logs: 1024 }).logs).toBe(1024);
  });

  it('refuses new work at the limit, never below it, and never without one', () => {
    expect(reached(2, 3)).toBe(false);
    expect(reached(3, 3)).toBe(true);
    expect(reached(4, 3)).toBe(true);
    expect(reached(0, 0)).toBe(true);
    expect(reached(1_000_000, null)).toBe(false);
    expect(remaining(1, 3)).toBe(2);
    expect(remaining(5, 3)).toBe(0);
    expect(remaining(5, null)).toBeNull();
  });

  it('reads an override of each quota within its bounds, or none for the default', () => {
    expect(overrideValue('servers', 'default')).toBeNull();
    expect(overrideValue('servers', 5)).toBe(5);
    expect(overrideValue('servers', 0)).toBe(0);
    expect(overrideValue('registry', 5 * 1024 ** 3)).toBe(5 * 1024 ** 3);
    expect(overrideValue('api_requests', 1)).toBe(1);
    expect(ownedLimitValue('default')).toBeNull();
    expect(ownedLimitValue(0)).toBe(0);
    for (const value of [-1, 1.5, '3', null, 1_000_001])
      expect(() => ownedLimitValue(value), String(value)).toThrow(
        expect.objectContaining({ code: 'quota_invalid' }),
      );
    for (const [quota, value] of [
      ['servers', -1],
      ['servers', 2.5],
      ['servers', Number.NaN],
      ['servers', Number.POSITIVE_INFINITY],
      ['servers', 1_000_001],
      ['servers', '3'],
      ['servers', null],
      ['registry', Number.MAX_SAFE_INTEGER + 2],
      ['logs', -1],
      ['api_requests', 0],
      ['deployments', 1e7],
    ] as const)
      expect(() => overrideValue(quota, value), `${quota}=${String(value)}`).toThrow(
        expect.objectContaining({ code: 'quota_invalid' }),
      );
    // Only the five quotas of an organization.
    expect(() => overrideValue('__proto__' as never, 1)).toThrow(
      expect.objectContaining({ code: 'quota_invalid' }),
    );
    expect(ORGANIZATION_QUOTAS).toEqual([
      'servers',
      'registry',
      'logs',
      'deployments',
      'api_requests',
    ]);
  });
});

describe('quota refusals', () => {
  it('answer 409 quota_exceeded naming the quota, its limit and the usage', () => {
    const error = new QuotaExceededError('servers', 3, 3, { organizationId: ORG });
    expect(isDomainError(error)).toBe(true);
    expect(error.kind).toBe('conflict');
    expect(error.code).toBe('quota_exceeded');
    expect(error.details).toEqual({ quota: 'servers', limit: 3, used: 3 });
    expect(error.message).toMatch(/3 servers/);
    // The subject is for the audit only: never part of what the caller reads.
    expect(JSON.stringify(error.details)).not.toContain(ORG);
    expect(error.refusal).toEqual({
      quota: 'servers',
      limit: 3,
      used: 3,
      subject: { organizationId: ORG },
    });
    expect(isQuotaRefusal(error)).toBe(true);
  });

  it('answer a rate of creations with 429 rate_limited and when to ask again', () => {
    const error = new QuotaRateLimitedError('organizations_per_network', 10, 3600, {
      accountId: ORG,
    });
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error.code).toBe('rate_limited');
    expect(error.retryAfterSeconds).toBe(3600);
    expect(error.details).toEqual({
      quota: 'organizations_per_network',
      limit: 10,
      retryAfterSeconds: 3600,
    });
    expect(isQuotaRefusal(error)).toBe(true);
    expect(isQuotaRefusal(new RateLimitedError('x', 1))).toBe(false);
    expect(isQuotaRefusal(new Error('x'))).toBe(false);
    expect(isQuotaRefusal(null)).toBe(false);
  });

  it('give every quota a message of its own', () => {
    const messages = new Set(
      (['servers', 'registry', 'deployments', 'organizations_owned'] as const).map(
        (quota) => new QuotaExceededError(quota, 1, 1, { organizationId: ORG }).message,
      ),
    );
    expect(messages.size).toBe(4);
  });
});

describe('windows', () => {
  it('cut UTC hours and days', () => {
    const now = new Date('2026-12-18T21:47:13.500Z');
    expect(hourWindow(now)).toEqual({
      start: new Date('2026-12-18T21:00:00.000Z'),
      end: new Date('2026-12-18T22:00:00.000Z'),
    });
    expect(dayWindow(now)).toEqual({
      start: new Date('2026-12-18T00:00:00.000Z'),
      end: new Date('2026-12-19T00:00:00.000Z'),
    });
    expect(utcDay(now)).toBe('2026-12-18');
    expect(utcDay(new Date('2026-12-31T23:59:59.999Z'))).toBe('2026-12-31');
  });

  it('count requests per key and wall minute, and say when the next minute starts', () => {
    const counters = new MinuteCounters();
    const start = Date.parse('2026-12-18T21:47:00.000Z');
    expect(counters.admit('a', 2, start + 10_000)).toEqual({ allowed: true, used: 1 });
    expect(counters.admit('a', 2, start + 20_000)).toEqual({ allowed: true, used: 2 });
    expect(counters.admit('a', 2, start + 30_000)).toEqual({
      allowed: false,
      used: 2,
      retryAfterSeconds: 30,
    });
    // Another key has its own count.
    expect(counters.admit('b', 2, start + 30_000).allowed).toBe(true);
    // The next minute starts again.
    expect(counters.admit('a', 2, start + 60_000)).toEqual({ allowed: true, used: 1 });
    expect(counters.used('a', start + 61_000)).toBe(1);
    expect(counters.used('a', start + 125_000)).toBe(0);
    // Without a limit, requests are counted and never refused.
    for (let i = 0; i < 5; i++) expect(counters.admit('c', null, start).allowed).toBe(true);
    expect(counters.used('c', start)).toBe(5);
  });

  it('forget the counts of past minutes', () => {
    const counters = new MinuteCounters();
    const start = Date.parse('2026-12-18T21:47:00.000Z');
    counters.admit('a', 5, start);
    counters.admit('b', 5, start + 61_000);
    counters.sweep(start + 61_000);
    expect(counters.size).toBe(1);
  });

  it('refuse a clock set back no more than one in time', () => {
    const counters = new MinuteCounters();
    const start = Date.parse('2026-12-18T21:47:30.000Z');
    expect(counters.admit('a', 1, start).allowed).toBe(true);
    // A clock set back to the previous minute does not open a fresh window.
    expect(counters.admit('a', 1, start - 60_000).allowed).toBe(false);
  });
});
