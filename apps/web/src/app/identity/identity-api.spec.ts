import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';

import {
  browserRequest,
  IDENTITY_FETCH,
  IdentityApi,
  IdentityRequestError,
  requestProblem,
} from './identity-api';

describe('browser identity transport', () => {
  const origin = 'https://shipkeep.example.com';
  const csrf = 'A'.repeat(43);
  const document = {
    location: { origin, protocol: 'https:' },
    cookie: `__Host-shipkeep_csrf=${csrf}`,
  };
  const send = vi.fn<(request: Request) => Promise<Response>>();
  let api: IdentityApi;
  beforeEach(() => {
    send.mockReset();
    TestBed.configureTestingModule({
      providers: [
        { provide: DOCUMENT, useValue: document },
        { provide: IDENTITY_FETCH, useValue: send },
      ],
    });
    api = TestBed.inject(IdentityApi);
  });
  it('sends credentials only in same-origin bodies/headers and binds retry keys', async () => {
    send.mockResolvedValue(
      new Response(
        JSON.stringify({
          userId: 'fixture',
          email: 'person@example.com',
          displayName: null,
          expiresAt: '2030-01-01T00:00:00Z',
        }),
      ),
    );
    const password = 'correct horse browser fixture';
    await api.login({ email: 'person@example.com', password }, 'test-request-key');
    const input = send.mock.calls.at(0)?.at(0);
    if (!input) throw new Error('missing request');
    expect(input.url).toBe(`${origin}/api/v1/auth/login`);
    expect(input.credentials).toBe('same-origin');
    expect(input.cache).toBe('no-store');
    expect(input.redirect).toBe('error');
    expect(input.headers.get('idempotency-key')).toBe('test-request-key');
    expect(input.headers.get('x-shipkeep-csrf')).toBe(csrf);
    expect(input.headers.has('origin')).toBe(false);
    expect(input.headers.has('authorization')).toBe(false);
    expect(await input.json()).toEqual({ email: 'person@example.com', password });
    expect(input.url).not.toContain(password);
  });
  it('rejects cross-origin and non-API destinations before sending cookies', () => {
    for (const url of ['https://attacker.example.com/api/v1/auth/login', `${origin}/outside`])
      expect(() => browserRequest(new Request(url), origin, document.cookie)).toThrow(
        'Request could not be sent.',
      );
    expect(() =>
      browserRequest(
        new Request(`${origin}/api/v1/auth/session`, { headers: { authorization: 'Bearer test' } }),
        origin,
        '',
      ),
    ).toThrow('Request could not be sent.');
  });

  it('bounds network waits and preserves caller cancellation', async () => {
    const input = browserRequest(new Request(`${origin}/api/v1/auth/session`), origin, '', 1);
    await new Promise<void>((resolve) => {
      input.signal.addEventListener(
        'abort',
        () => {
          resolve();
        },
        { once: true },
      );
    });
    expect(input.signal.aborted).toBe(true);
    const cancel = new AbortController();
    cancel.abort();
    const cancelled = browserRequest(
      new Request(`${origin}/api/v1/auth/session`, { signal: cancel.signal }),
      origin,
      '',
    );
    expect(cancelled.signal.aborted).toBe(true);
  });
  it('names the account the page shows on every request but the sign-in ones (#692)', () => {
    const read = browserRequest(
      new Request(`${origin}/api/v1/organizations`, { headers: { 'Shipkeep-Account': 'forged' } }),
      origin,
      '',
      undefined,
      'account-a',
    );
    expect(read.headers.get('Shipkeep-Account')).toBe('account-a');
    // Signing in finds out whose session it is: no account is named there.
    const session = browserRequest(
      new Request(`${origin}/api/v1/auth/session`),
      origin,
      '',
      undefined,
      'account-a',
    );
    expect(session.headers.has('Shipkeep-Account')).toBe(false);
    // Signed out, a page names none, and a caller cannot name one for it.
    const anonymous = browserRequest(
      new Request(`${origin}/api/v1/organizations`, { headers: { 'Shipkeep-Account': 'forged' } }),
      origin,
      '',
    );
    expect(anonymous.headers.has('Shipkeep-Account')).toBe(false);
  });
  it('names the account on the account routes under /auth/, not on those that sign in (#692)', () => {
    const named = (path: string, method = 'POST') =>
      browserRequest(
        new Request(`${origin}/api/v1/auth/${path}`, { method }),
        origin,
        '',
        undefined,
        'account-a',
      ).headers.get('Shipkeep-Account');
    // A page that still shows A must not change B's profile, sessions or second factor.
    for (const path of ['profile', 'sessions/revoke-others', 'sessions/s-1/revoke', 'mfa/disable'])
      expect(named(path)).toBe('account-a');
    expect(named('sessions', 'GET')).toBe('account-a');
    // Finding out or establishing whose session it is names no account, nor does signing the
    // browser out.
    for (const path of [
      'login',
      'logout',
      'register',
      'verification/request',
      'verify',
      'reset/request',
      'reset',
    ])
      expect(named(path)).toBeNull();
    for (const path of ['session', 'options']) expect(named(path, 'GET')).toBeNull();
    // A path that only starts like a sign-in route is not one.
    expect(named('sessions-extra')).toBe('account-a');
  });

  it('does not fall back to insecure or ambiguous CSRF cookies', () => {
    for (const cookie of [
      `shipkeep_csrf=${csrf}`,
      `__Host-shipkeep_csrf=${csrf}; __Host-shipkeep_csrf=${csrf}`,
    ]) {
      const input = browserRequest(
        new Request(`${origin}/api/v1/auth/logout`, { method: 'POST' }),
        origin,
        cookie,
      );
      expect(input.headers.has('x-shipkeep-csrf')).toBe(false);
    }
  });
  it('uses bounded retry metadata and safe messages instead of server or network details', async () => {
    send.mockResolvedValue(
      new Response(JSON.stringify({ detail: 'password=private fixture', status: 429 }), {
        status: 429,
        headers: { 'retry-after': '60' },
      }),
    );
    const failure: unknown = await api.session().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(IdentityRequestError);
    if (!(failure instanceof IdentityRequestError)) throw new Error('missing safe error');
    expect(failure.retryAfterSeconds).toBe(60);
    expect(failure.message).not.toContain('private');
    send.mockRejectedValue(new Error('transport contains private fixture'));
    await expect(api.session()).rejects.toThrow('Connection lost.');
  });
  it('asks what the sign-in screens may offer, and keeps the code of a refusal', async () => {
    send.mockResolvedValueOnce(new Response(JSON.stringify({ email: false })));
    expect(await api.options()).toEqual({ email: false });
    const asked = send.mock.calls.at(0)?.at(0);
    expect(asked?.method).toBe('GET');
    expect(asked?.url).toBe(`${origin}/api/v1/auth/options`);
    // Only the bounded code of the problem is kept, never the text the server wrote.
    send.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'email_not_configured',
          detail: 'text written by the server',
          status: 409,
        }),
        { status: 409, headers: { 'content-type': 'application/problem+json' } },
      ),
    );
    const refusal = await api
      .register({ email: 'person@example.com', password: 'a passphrase long enough' }, 'key')
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(IdentityRequestError);
    expect(refusal).toMatchObject({ status: 409 });
    expect((refusal as IdentityRequestError).problem).toEqual({ code: 'email_not_configured' });
    expect((refusal as Error).message).not.toContain('written by the server');
  });
  it('handles empty successful responses without parsing a credential into state', async () => {
    send.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(
      api.verifyEmail({ token: 'B'.repeat(43), password: 'private fixture' }, 'request-key'),
    ).resolves.toBeUndefined();
    await expect(api.logout('request-key')).resolves.toBeUndefined();
    await expect(api.session()).rejects.toThrow('temporarily unavailable');
  });
});

describe('requestProblem', () => {
  it('keeps a purge date and the organizations of a deletion refusal, checked', () => {
    const organization = { id: '01900000-0000-7000-8000-000000000001', name: 'Acme', slug: 'acme' };
    expect(
      requestProblem({
        code: 'account_sole_owner',
        details: { organizations: [organization], purgeAt: '2026-12-25T20:00:00.000Z' },
      }),
    ).toEqual({
      code: 'account_sole_owner',
      organizations: [organization],
      purgeAt: '2026-12-25T20:00:00.000Z',
    });
    for (const organizations of [
      [{ ...organization, slug: 'Not A Slug' }],
      [{ ...organization, id: 'x' }],
      [{ ...organization, name: '' }],
      'acme',
      Array.from({ length: 101 }, () => organization),
    ])
      expect(requestProblem({ code: 'account_sole_owner', details: { organizations } })).toEqual({
        code: 'account_sole_owner',
      });
    for (const purgeAt of ['tomorrow', '2026-12-25', 42])
      expect(requestProblem({ code: 'account_deleting', details: { purgeAt } })).toEqual({
        code: 'account_deleting',
      });
  });

  it('keeps only a well-formed code and a small index', () => {
    expect(
      requestProblem({ code: 'node_public_address_invalid', details: { index: 2 }, title: 'x' }),
    ).toEqual({ code: 'node_public_address_invalid', index: 2 });
    expect(
      requestProblem({ code: 'domain_taken', details: { hostname: 'a.example.com' } }),
    ).toEqual({ code: 'domain_taken' });
    for (const body of [
      undefined,
      null,
      'text',
      { code: 42 },
      { code: '<script>' },
      { code: 'x'.repeat(65) },
    ])
      expect(requestProblem(body)).toBeUndefined();
    for (const index of [-1, 1.5, 1000, '1'])
      expect(requestProblem({ code: 'a_b', details: { index } })).toEqual({ code: 'a_b' });
  });

  it('keeps a suspension reason only when it is one of the closed list (ADR 0037)', () => {
    expect(requestProblem({ code: 'account_suspended', details: { reason: 'security' } })).toEqual({
      code: 'account_suspended',
      reason: 'security',
    });
    for (const reason of ['Abuse', 'spam', '<b>abuse</b>', 1, null, 'abuse '])
      expect(requestProblem({ code: 'account_suspended', details: { reason } })).toEqual({
        code: 'account_suspended',
      });
  });

  it('says why an account or an organization is suspended, in fixed words', () => {
    expect(
      new IdentityRequestError(403, 0, { code: 'account_suspended', reason: 'terms' }).message,
    ).toBe('This account is suspended by the operator of this installation. Reason: terms.');
    expect(new IdentityRequestError(403, 0, { code: 'account_suspended' }).message).toBe(
      'This account is suspended by the operator of this installation.',
    );
    expect(
      new IdentityRequestError(409, 0, { code: 'organization_suspended', reason: 'legal' }).message,
    ).toBe(
      'This organization is suspended by the operator of this installation. Reason: legal. Its applications keep running; it can be read, exported and deleted, and nothing else.',
    );
  });

  it('says that a role is in the way when a new token is refused a permission', () => {
    const refused = new IdentityRequestError(403, 0, { code: 'api_token_permission_denied' });
    expect(refused.message).toContain('Your role does not allow one of these permissions');
    expect(new IdentityRequestError(403).message).toContain('not permitted for your account');
  });

  it('keeps the quota a refusal names, and only a known one (ADR 0037)', () => {
    expect(
      requestProblem({ code: 'quota_exceeded', details: { quota: 'servers', limit: 3, used: 3 } }),
    ).toEqual({ code: 'quota_exceeded', quota: 'servers' });
    expect(
      requestProblem({ code: 'rate_limited', details: { quota: 'organizations_per_network' } }),
    ).toEqual({ code: 'rate_limited', quota: 'organizations_per_network' });
    for (const quota of ['<b>', 'constructor', '__proto__', 7, 'Servers'])
      expect(requestProblem({ code: 'quota_exceeded', details: { quota } })).toEqual({
        code: 'quota_exceeded',
      });
    // Each refusal says what to do, never the server's text.
    expect(
      new IdentityRequestError(409, 0, { code: 'quota_exceeded', quota: 'organizations_owned' })
        .message,
    ).toMatch(/owns as many organizations/);
    expect(
      new IdentityRequestError(429, 60, { code: 'rate_limited', quota: 'api_requests' }).message,
    ).toMatch(/too many requests this minute/);
    // Without a known quota, the generic text of its status.
    expect(new IdentityRequestError(409, 0, { code: 'quota_exceeded' }).message).toMatch(
      /conflicts/,
    );
  });
});
