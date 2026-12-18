import { Secret } from '@shipkeep/domain';

import { MonitorToken } from './monitor-token';

describe('MonitorToken (ADR 0037)', () => {
  const token = 'Zx9-f3a9c2e1_f3a9c2e1.f3a9c2e1~f3a9c2e1';
  const monitor = new MonitorToken(new Secret(token));

  it('has no route at all when the setting is unset', () => {
    const off = new MonitorToken(undefined);
    expect(off.access([])).toBe('off');
    expect(off.access([`Bearer ${token}`])).toBe('off');
    expect(off.access(['Bearer '])).toBe('off');
  });

  it('opens to the token, alone, as a bearer token', () => {
    expect(monitor.access([`Bearer ${token}`])).toBe('granted');
    // The scheme is case-insensitive (RFC 9110, 11.1); the token is not.
    expect(monitor.access([`bearer ${token}`])).toBe('granted');
    expect(monitor.access([`BEARER ${token}`])).toBe('granted');
  });

  it('refuses everything else', () => {
    const refused = [
      [],
      [''],
      ['Bearer'],
      ['Bearer '],
      [token],
      [`Basic ${token}`],
      [`Token ${token}`],
      [`Bearer  ${token}`],
      [`Bearer ${token} `],
      [` Bearer ${token}`],
      [`Bearer ${token}\n`],
      [`Bearer ${token}\u0000`],
      [`Bearer ${token}x`],
      [`Bearer ${token.slice(0, -1)}`],
      [`Bearer ${token.toLowerCase()}`],
      [`Bearer ${token.toUpperCase()}`],
      [`Bearer ${token},Bearer ${token}`],
      [`Bearer ${'a'.repeat(10_000)}`],
      [`Bearer ${token.replace('Z', 'Ž')}`],
      // Two headers, even both right: a proxy and a client would disagree on which one counts.
      [`Bearer ${token}`, `Bearer ${token}`],
      [`Bearer ${token}`, 'Bearer other-token-of-the-same-length-000'],
    ];
    for (const headers of refused)
      expect(monitor.access(headers), JSON.stringify(headers)).toBe('refused');
  });

  it('keeps the token out of its own rendering', () => {
    expect(JSON.stringify(monitor)).not.toContain(token);
    expect(String(monitor)).not.toContain(token);
  });
});
