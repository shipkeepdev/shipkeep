import { Secret } from '@shipkeep/domain';
import type { Request, Response } from 'express';

import { resourceActor } from '../application/resource-security-context';

import {
  assertOrigin,
  cookiePolicy,
  readCredential,
  resourceContext,
  setSessionCookies,
  type IdentityRequest,
  upgradeClientIp,
} from './session-http';

describe('HTTP session boundary', () => {
  const token = 'A'.repeat(43);
  it('preserves only the authenticated principal and keeps bearer credentials redacted', () => {
    const base = {
      userId: 'user-id',
      email: 'person@example.com',
      securityVersion: 3,
      expiresAt: new Date(),
      token: new Secret(token),
    };
    const input = {
      ip: '127.0.0.1',
      headers: { 'user-agent': 'Fixture' },
      body: { userId: 'forged', apiCredential: { id: 'forged', value: token } },
    } as IdentityRequest;
    expect(() => resourceContext(input)).toThrow('Authentication failed.');
    input.identity = { ...base, kind: 'session', displayName: null, sessionId: 'session-id' };
    const session = resourceContext(input);
    expect(session).toEqual({
      userId: base.userId,
      securityVersion: 3,
      ip: '127.0.0.1',
      userAgent: 'Fixture',
      // Kept so that a stream can check the session it was opened under; never an API credential.
      session: { token: base.token },
    });
    expect(session.apiCredential).toBeUndefined();
    expect(JSON.stringify(session)).not.toContain(token);
    input.identity = { ...base, kind: 'api_token', displayName: null, tokenId: 'token-id' };
    const context = resourceContext(input);
    expect(context.apiCredential?.id).toBe('token-id');
    expect(context.apiCredential?.value).toBe(base.token);
    expect(context.session).toBeUndefined();
    expect(JSON.stringify(context)).not.toContain(token);
  });
  it('keeps one of two words for the program behind a token, and nothing else (ADR 0040)', () => {
    const asked = (kind: 'session' | 'api_token', client?: string | string[]) => {
      const caller = {
        userId: 'user-id',
        email: 'person@example.com',
        displayName: null,
        securityVersion: 3,
        expiresAt: new Date(),
        token: new Secret(token),
      };
      const identity =
        kind === 'session'
          ? { ...caller, kind, sessionId: 'session-id' }
          : { ...caller, kind, tokenId: 'token-id' };
      const input = {
        ip: '127.0.0.1',
        headers: { 'shipkeep-client': client },
        identity,
      } as unknown as IdentityRequest;
      return resourceActor(resourceContext(input));
    };
    expect(asked('api_token', 'mcp')).toEqual({
      kind: 'api_token',
      id: 'token-id',
      ip: '127.0.0.1',
      through: 'mcp',
    });
    expect(asked('api_token', 'cli').through).toBe('cli');
    for (const other of [undefined, '', 'MCP', 'mcp, cli', 'x'.repeat(4096), ['mcp', 'cli']])
      expect(asked('api_token', other)).not.toHaveProperty('through');
    // A person's own session is the browser: the header says nothing about it.
    expect(asked('session', 'mcp')).not.toHaveProperty('through');
  });
  it('requires a unique, canonical cookie value', () => {
    expect(
      readCredential(`other=value; shipkeep_session=${token}`, 'shipkeep_session').expose(),
    ).toBe(token);
    for (const cookie of [
      undefined,
      'shipkeep_session=bad',
      `shipkeep_session=${token}; shipkeep_session=${token}`,
      `shipkeep_session=%41${token}`,
    ]) {
      expect(() => readCredential(cookie, 'shipkeep_session')).toThrow('Authentication failed.');
    }
  });
  it('only accepts the configured origin for mutations', () => {
    const request = (origin?: string, site?: string) =>
      ({ headers: { origin, 'sec-fetch-site': site } }) as Request;
    expect(() => {
      assertOrigin(request('https://shipkeep.example.com'), 'https://shipkeep.example.com');
    }).not.toThrow();
    for (const origin of [
      undefined,
      'null',
      'https://attacker.example.com',
      'https://shipkeep.example.com.attacker.com',
      'https://shipkeep.example.com/',
    ]) {
      expect(() => {
        assertOrigin(request(origin), 'https://shipkeep.example.com');
      }).toThrow();
    }
    expect(() => {
      assertOrigin(
        request('https://shipkeep.example.com', 'cross-site'),
        'https://shipkeep.example.com',
      );
    }).toThrow();
  });
  it('sets host-bound secure cookies on HTTPS and keeps only CSRF readable by JavaScript', () => {
    const cookie = vi.fn();
    const response = { cookie } as unknown as Response;
    const grant = {
      userId: 'test-user',
      email: 'person@example.com',
      displayName: null,
      token: new Secret(token),
      csrf: new Secret('B'.repeat(43)),
      expiresAt: new Date(Date.now() + 10000),
    };
    const policy = cookiePolicy('https://shipkeep.example.com');
    setSessionCookies(response, grant, policy);
    expect(cookie).toHaveBeenCalledWith(
      '__Host-shipkeep_session',
      token,
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        path: '/',
        expires: grant.expiresAt,
      }),
    );
    expect(cookie).toHaveBeenCalledWith(
      '__Host-shipkeep_csrf',
      grant.csrf.expose(),
      expect.objectContaining({ httpOnly: false, secure: true }),
    );
    expect(cookie.mock.calls.every((call) => !Object.hasOwn(call[2] as object, 'domain'))).toBe(
      true,
    );
    expect(cookiePolicy('http://localhost:3000')).toMatchObject({
      name: 'shipkeep_session',
      secure: false,
    });
  });
});

describe('the client address of a WebSocket upgrade', () => {
  const request = (peer: string, forwarded?: string) => ({
    socket: { remoteAddress: peer },
    headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  });

  it('reads the forwarded client only behind a trusted proxy, as Express does', () => {
    expect(upgradeClientIp(request('127.0.0.1', '203.0.113.5') as never, 'none')).toBe('127.0.0.1');
    expect(upgradeClientIp(request('127.0.0.1', '203.0.113.5') as never, 'loopback')).toBe(
      '203.0.113.5',
    );
    expect(upgradeClientIp(request('::ffff:127.0.0.1', '203.0.113.5') as never, 'loopback')).toBe(
      '203.0.113.5',
    );
    // A forged first entry is never taken: only what the trusted hop added counts.
    expect(
      upgradeClientIp(request('127.0.0.1', '198.51.100.9, 203.0.113.5') as never, 'loopback'),
    ).toBe('203.0.113.5');
    expect(upgradeClientIp(request('10.0.0.2', '203.0.113.5') as never, '10.0.0.2')).toBe(
      '203.0.113.5',
    );
    // An untrusted peer keeps its own address, whatever it forwards.
    expect(upgradeClientIp(request('198.51.100.7', '203.0.113.5') as never, 'loopback')).toBe(
      '198.51.100.7',
    );
    expect(upgradeClientIp(request('127.0.0.1', 'not-an-ip') as never, 'loopback')).toBe(
      '127.0.0.1',
    );
  });
});
