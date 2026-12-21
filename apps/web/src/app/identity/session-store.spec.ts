import { TestBed } from '@angular/core/testing';

import { DOCUMENT } from '@angular/common';

import { IdentityApi, IdentityRequestError, type SessionProfile } from './identity-api';
import { SessionStore } from './session-store';
import { ShownAccount } from './shown-account';

describe('session state', () => {
  const profile = {
    userId: 'fixture',
    email: 'person@example.com',
    displayName: null,
    expiresAt: '2030-01-01T00:00:00Z',
  };
  /** The session as `GET /auth/session` answers it: with what the account must accept. */
  const current = { ...profile, pendingDocuments: [] };
  const api = {
    session: vi.fn<IdentityApi['session']>(),
    login: vi.fn<IdentityApi['login']>(),
    logout: vi.fn<IdentityApi['logout']>(),
    setDisplayName: vi.fn<IdentityApi['setDisplayName']>(),
  };
  let store: SessionStore;
  beforeEach(() => {
    vi.resetAllMocks();
    TestBed.configureTestingModule({ providers: [{ provide: IdentityApi, useValue: api }] });
    store = TestBed.inject(SessionStore);
  });
  it('names the account it shows to the API, and reloads once the session is another account (#692)', async () => {
    const reload = vi.fn();
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: IdentityApi, useValue: api },
        { provide: DOCUMENT, useValue: { location: { reload } } },
      ],
    });
    const session = TestBed.inject(SessionStore);
    const shown = TestBed.inject(ShownAccount);
    session.accept(profile);
    TestBed.tick();
    expect(shown.id()).toBe('fixture');
    session.clear();
    TestBed.tick();
    expect(shown.id()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    // An answer of the API says the session belongs to someone else now: the page reloads.
    await shown.observe(
      new Response(JSON.stringify({ code: 'session_account_changed' }), { status: 409 }),
    );
    TestBed.tick();
    expect(reload).toHaveBeenCalledTimes(1);
    // Another conflict is the page's own business.
    await shown.observe(new Response(JSON.stringify({ code: 'name_taken' }), { status: 409 }));
    TestBed.tick();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('signs the page out once its requests are refused because the session expired, and only then', async () => {
    const shown = TestBed.inject(ShownAccount);
    const refusal = (path: string) =>
      Object.defineProperty(new Response(null, { status: 401 }), 'url', {
        value: `https://panel.example.com${path}`,
      });
    store.accept(profile);
    TestBed.tick();
    // A form refuses a wrong password with 401: the session is still good, and nothing changes.
    api.session.mockResolvedValue(current);
    await shown.observe(refusal('/api/v1/organizations/o/join-tokens'));
    TestBed.tick();
    await vi.waitFor(() => {
      expect(api.session).toHaveBeenCalledTimes(1);
    });
    expect(store.state()).toBe('authenticated');
    // The session expired: a page's dozen requests are refused at once, and one check signs it out.
    api.session.mockRejectedValue(new IdentityRequestError(401));
    for (let i = 0; i < 12; i++) await shown.observe(refusal('/api/v1/organizations/o/nodes'));
    TestBed.tick();
    await vi.waitFor(() => {
      expect(store.state()).toBe('anonymous');
    });
    expect(api.session).toHaveBeenCalledTimes(2);
    // The routes of signing in and of the session itself say nothing new.
    store.accept(profile);
    TestBed.tick();
    await shown.observe(refusal('/api/v1/auth/mfa'));
    TestBed.tick();
    expect(api.session).toHaveBeenCalledTimes(2);
    expect(store.state()).toBe('authenticated');
  });

  it('checks one at a time, and once more for a refusal that came meanwhile, of the session then current', async () => {
    const shown = TestBed.inject(ShownAccount);
    const refusal = () =>
      Object.defineProperty(new Response(null, { status: 401 }), 'url', {
        value: 'https://panel.example.com/api/v1/organizations/o/nodes',
      });
    let settle: (value: Awaited<ReturnType<IdentityApi['session']>>) => void = () => undefined;
    let fail: (error: unknown) => void = () => undefined;
    const pending = () =>
      new Promise<Awaited<ReturnType<IdentityApi['session']>>>((resolve, reject) => {
        settle = resolve;
        fail = reject;
      });
    store.accept(profile);
    TestBed.tick();
    api.session.mockImplementation(pending);
    await shown.observe(refusal());
    TestBed.tick();
    expect(api.session).toHaveBeenCalledTimes(1);
    // More refusals while the check runs start none of their own...
    for (let i = 0; i < 5; i++) {
      await shown.observe(refusal());
      TestBed.tick();
    }
    expect(api.session).toHaveBeenCalledTimes(1);
    // ...and one more check once it settles.
    settle(current);
    await vi.waitFor(() => {
      expect(api.session).toHaveBeenCalledTimes(2);
    });
    settle(current);
    await Promise.resolve();
    expect(store.state()).toBe('authenticated');

    // A sign-in while a check runs: that check's 401 is the earlier session's, and is ignored;
    // the new session's refusal, which came meanwhile, is checked once it settles.
    api.session.mockClear();
    api.session.mockImplementation(pending);
    await shown.observe(refusal());
    TestBed.tick();
    expect(api.session).toHaveBeenCalledTimes(1);
    store.accept({ ...profile, userId: 'fixture' });
    await shown.observe(refusal());
    TestBed.tick();
    fail(new IdentityRequestError(401));
    await vi.waitFor(() => {
      expect(api.session).toHaveBeenCalledTimes(2);
    });
    expect(store.state()).toBe('authenticated');
    fail(new IdentityRequestError(401));
    await vi.waitFor(() => {
      expect(store.state()).toBe('anonymous');
    });
  });

  it('distinguishes expired credentials from an unavailable service', async () => {
    api.session.mockRejectedValue(new IdentityRequestError(401));
    await store.refresh();
    expect(store.state()).toBe('anonymous');
    api.session.mockRejectedValue(new IdentityRequestError(503));
    await store.refresh();
    expect(store.state()).toBe('unavailable');
  });

  it('accepts a server-confirmed session and preserves it when a new login fails', async () => {
    api.session.mockResolvedValue(current);
    await store.refresh();
    expect(store.state()).toBe('authenticated');
    const credentials = { email: profile.email, password: 'correct horse browser fixture' };
    api.login.mockRejectedValue(new IdentityRequestError(401));
    await expect(store.login(credentials, 'request-key')).rejects.toThrow('could not be verified');
    expect(store.profile()).toEqual(profile);
    api.login.mockResolvedValue({ ...profile, expiresAt: '2030-01-02T00:00:00Z' });
    await store.login(credentials, 'new-request-key');
    expect(store.profile()?.expiresAt).toBe('2030-01-02T00:00:00Z');
  });
  it('prevents a late session check from restoring a signed-out session', async () => {
    let resolve: ((value: typeof current) => void) | undefined;
    api.session.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const loading = store.refresh();
    api.logout.mockResolvedValue();
    await store.logout('request-key');
    resolve?.(current);
    await loading;
    expect(store.state()).toBe('anonymous');
    expect(store.profile()).toBeNull();
  });
  it('never lets a late name change restore a signed-out session (#251)', async () => {
    store.accept(profile);
    let resolve: ((value: SessionProfile) => void) | undefined;
    api.setDisplayName.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const renaming = store.setDisplayName('Ada');
    api.logout.mockResolvedValue();
    await store.logout('request-key');
    resolve?.({ ...profile, displayName: 'Ada' });
    await renaming;
    expect(store.state()).toBe('anonymous');
    expect(store.profile()).toBeNull();
  });
  it('lets a logout win even when the name answer arrives before it ends (#251)', async () => {
    store.accept(profile);
    let named: ((value: SessionProfile) => void) | undefined;
    let left: (() => void) | undefined;
    api.setDisplayName.mockReturnValue(
      new Promise((done) => {
        named = done;
      }),
    );
    api.logout.mockReturnValue(
      new Promise((done) => {
        left = done;
      }),
    );
    const renaming = store.setDisplayName('Ada');
    const leaving = store.logout('request-key');
    named?.({ ...profile, displayName: 'Ada' });
    await renaming;
    left?.();
    await leaving;
    expect(store.state()).toBe('anonymous');
    expect(store.profile()).toBeNull();
  });

  it('applies a name answer to the same session without a new revision', async () => {
    store.accept(profile);
    api.setDisplayName.mockResolvedValue({ ...profile, displayName: 'Ada' });
    await store.setDisplayName('Ada');
    expect(store.profile()?.displayName).toBe('Ada');
    expect(store.state()).toBe('authenticated');
  });

  it('keeps private MFA/token grants out of the session and does not pretend a failed logout succeeded', async () => {
    const grant = { ...profile, token: 'private fixture', recoveryCodes: ['private fixture'] };
    store.accept(grant);
    expect(store.profile()).toEqual(profile);
    api.logout.mockRejectedValue(new IdentityRequestError(0));
    await expect(store.logout('request-key')).rejects.toThrow('Connection lost.');
    expect(store.state()).toBe('authenticated');
  });
  it('treats a 401 logout as already signed out', async () => {
    store.accept(profile);
    api.logout.mockRejectedValue(new IdentityRequestError(401));
    await store.logout('request-key');
    expect(store.state()).toBe('anonymous');
    expect(store.profile()).toBeNull();
  });

  it('settles a pending session check when a superseding login fails', async () => {
    let resolve: ((value: typeof current) => void) | undefined;
    api.session.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const loading = store.refresh();
    api.session.mockRejectedValueOnce(new IdentityRequestError(401));
    api.login.mockRejectedValue(new IdentityRequestError(401));
    await expect(
      store.login({ email: profile.email, password: 'correct horse browser fixture' }, 'key'),
    ).rejects.toThrow('could not be verified');
    resolve?.(current);
    await loading;
    await vi.waitFor(() => {
      expect(store.state()).toBe('anonymous');
    });
  });
});
