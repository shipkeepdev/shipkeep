import { Secret } from '@shipkeep/domain';

import { AuthenticationError } from '../domain/identity-policy';

import { SessionCommands } from './session-commands';

const TOKEN = new Secret('A'.repeat(43));
const NOW = new Date('2026-11-12T12:00:00Z');

function commands(overrides: { session?: object; user?: object; found?: boolean } = {}) {
  let touched = 0;
  const lookups: string[] = [];
  const store = {
    findSession: (hash: string) => {
      lookups.push(hash);
      if (overrides.found === false) return Promise.resolve(null);
      return Promise.resolve({
        session: {
          id: 's1',
          userId: 'u1',
          securityVersion: 3,
          createdAt: new Date('2026-11-12T11:00:00Z'),
          lastSeenAt: new Date('2026-11-12T11:59:00Z'),
          expiresAt: new Date('2026-11-19T11:00:00Z'),
          revokedAt: null,
          ...overrides.session,
        },
        user: { id: 'u1', status: 'active', securityVersion: 3, ...overrides.user },
      });
    },
    touchSession: () => {
      touched += 1;
      return Promise.resolve(true);
    },
  };
  const hashed: { purpose: string; token: Secret }[] = [];
  const secrets = {
    hash: (purpose: string, token: Secret) => {
      hashed.push({ purpose, token });
      return `${purpose}-hash`;
    },
  };
  const service = new SessionCommands(
    store as never,
    {} as never,
    secrets as never,
    {} as never,
    {} as never,
  );
  return { service, lookups, hashed, touched: () => touched };
}

describe('SessionCommands.assertLive', () => {
  it('accepts a live session of the same user without counting as activity', async () => {
    const { service, lookups, hashed, touched } = commands();
    await expect(service.assertLive('u1', TOKEN, NOW)).resolves.toBeUndefined();
    // The session looked up is the one of the token given, hashed as a session token.
    expect(hashed).toHaveLength(1);
    expect(hashed[0]?.purpose).toBe('session');
    expect(hashed[0]?.token).toBe(TOKEN);
    expect(lookups).toEqual(['session-hash']);
    // A stream left open must not keep an idle session alive.
    expect(touched()).toBe(0);
  });

  it.each([
    ['a session that no longer exists', { found: false }],
    ['a revoked session (sign-out)', { session: { revokedAt: new Date('2026-11-12T11:59:30Z') } }],
    ['a session past its absolute lifetime', { session: { createdAt: new Date('2020-01-01') } }],
    ['a session of another user', { session: { userId: 'u2' } }],
    ['a disabled account', { user: { status: 'disabled' } }],
    ['a suspended account', { user: { status: 'suspended', suspensionReason: 'abuse' } }],
    ['an account being deleted', { user: { status: 'deleting' } }],
    ['a password change since sign-in', { user: { securityVersion: 4 } }],
  ])('refuses %s', async (_, overrides) => {
    const { service } = commands(overrides);
    await expect(service.assertLive('u1', TOKEN, NOW)).rejects.toBeInstanceOf(AuthenticationError);
  });

  it('refuses a malformed token before any lookup', async () => {
    const { service, lookups } = commands();
    await expect(service.assertLive('u1', new Secret('short'), NOW)).rejects.toBeInstanceOf(
      AuthenticationError,
    );
    expect(lookups).toEqual([]);
  });
});

describe('SessionCommands.login of a suspended account (ADR 0037, section 7)', () => {
  const PASSWORD = new Secret('the right passphrase');
  function signIn(user: object, matched: boolean) {
    const locked: string[] = [];
    const store = {
      findUserByEmail: () => Promise.resolve({ id: 'u1', securityVersion: 3, ...user }),
      withUserLock: (id: string) => {
        locked.push(id);
        return Promise.reject(new Error('no session may be issued'));
      },
    };
    const passwords = { verify: () => Promise.resolve(matched) };
    const service = new SessionCommands(
      store as never,
      passwords as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const attempt = service.login(
      { email: 'owner@example.com', password: PASSWORD, ip: '203.0.113.5', userAgent: 'test' },
      NOW,
    );
    return { attempt, locked };
  }

  it('says that it is suspended, and why, only after the right password', async () => {
    const { attempt, locked } = signIn({ status: 'suspended', suspensionReason: 'terms' }, true);
    await expect(attempt).rejects.toMatchObject({
      kind: 'forbidden',
      code: 'account_suspended',
      details: { reason: 'terms' },
    });
    // No session is issued, and nothing is locked or written.
    expect(locked).toEqual([]);
  });

  it('answers a wrong password as for any account', async () => {
    const { attempt } = signIn({ status: 'suspended', suspensionReason: 'terms' }, false);
    await expect(attempt).rejects.toBeInstanceOf(AuthenticationError);
  });
});
