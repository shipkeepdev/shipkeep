import { FAILED_SESSION_LIMIT, FAILED_SESSION_WINDOW_MS, FailedSessions } from './failed-sessions';

describe('FailedSessions', () => {
  it('holds a network back after too many failures, until its window ends', () => {
    const failures = new FailedSessions();
    for (let i = 0; i < FAILED_SESSION_LIMIT - 1; i++)
      failures.record('198.51.100.7', `cookie-${String(i)}`, 1000 + i);
    expect(failures.blockedUntil('198.51.100.7', 2000)).toBeUndefined();
    failures.record('198.51.100.7', 'cookie-last', 2000);
    expect(failures.blockedUntil('198.51.100.7', 2001)).toBe(1000 + FAILED_SESSION_WINDOW_MS);
    // Another network is not affected.
    expect(failures.blockedUntil('198.51.100.8', 2001)).toBeUndefined();
    // The window ends: the network starts again from zero.
    expect(failures.blockedUntil('198.51.100.7', 1000 + FAILED_SESSION_WINDOW_MS)).toBeUndefined();
    failures.record('198.51.100.7', 'cookie-0', 1000 + FAILED_SESSION_WINDOW_MS + 1);
    expect(
      failures.blockedUntil('198.51.100.7', 1000 + FAILED_SESSION_WINDOW_MS + 2),
    ).toBeUndefined();
  });

  it('counts one IPv6 /64 as one network', () => {
    const failures = new FailedSessions();
    for (let i = 0; i < FAILED_SESSION_LIMIT; i++)
      failures.record(`2001:db8:1:2::${i.toString(16)}`, `cookie-${String(i)}`, 1000);
    expect(failures.blockedUntil('2001:db8:1:2:ffff::1', 1001)).toBeDefined();
    expect(failures.blockedUntil('2001:db8:1:3::1', 1001)).toBeUndefined();
  });

  it('keeps its memory bounded under a flood of networks', () => {
    const failures = new FailedSessions();
    for (let i = 0; i < 25_000; i++)
      failures.record(
        `10.${String((i >> 16) & 255)}.${String((i >> 8) & 255)}.${String(i & 255)}`,
        'cookie',
        1000,
      );
    const size = (failures as unknown as { networks: Map<string, unknown> }).networks.size;
    expect(size).toBeLessThanOrEqual(10_000);
  });

  it('counts the one cookie of an expired session once, however many requests carry it', () => {
    const failures = new FailedSessions();
    // A page of the dashboard sends a dozen requests at once, all with the same dead cookie.
    for (let i = 0; i < FAILED_SESSION_LIMIT * 3; i++)
      failures.record('198.51.100.7', 'expired-session', 1000 + i);
    expect(failures.blockedUntil('198.51.100.7', 2000)).toBeUndefined();
    // Other cookies from the same network still count, each once.
    for (let i = 0; i < FAILED_SESSION_LIMIT - 2; i++)
      failures.record('198.51.100.7', `guess-${String(i)}`, 2000);
    expect(failures.blockedUntil('198.51.100.7', 2001)).toBeUndefined();
    failures.record('198.51.100.7', 'guess-last', 2001);
    expect(failures.blockedUntil('198.51.100.7', 2002)).toBe(1000 + FAILED_SESSION_WINDOW_MS);
  });

  it('still counts every failure past the cookies it remembers', () => {
    const failures = new FailedSessions();
    // Far more distinct cookies than it keeps: none of them may slip through uncounted.
    for (let i = 0; i < FAILED_SESSION_LIMIT; i++)
      failures.record('203.0.113.9', `flood-${String(i % 100)}-${String(i)}`, 1000);
    expect(failures.blockedUntil('203.0.113.9', 1001)).toBeDefined();
    const repeat = new FailedSessions();
    for (let i = 0; i < 200; i++) repeat.record('203.0.113.10', `flood-${String(i)}`, 1000);
    // Past the remembered ones, a cookie seen before counts again rather than being skipped.
    for (let i = 0; i < 10; i++) repeat.record('203.0.113.10', `flood-${String(150 + i)}`, 1000);
    const entry = (
      repeat as unknown as { networks: Map<string, { count: number; cookies: Set<string> }> }
    ).networks.get('203.0.113.10');
    expect(entry?.count).toBe(210);
    expect(entry?.cookies.size).toBeLessThanOrEqual(64);
  });
});
