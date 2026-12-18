import { TestBed } from '@angular/core/testing';

import { AuthFormStore, AuthHandoff, passwordScore } from './auth-form-store';
import { AuthOptions } from './auth-options';
import { IdentityApi, IdentityRequestError } from './identity-api';
import { NO_LEGAL_DOCUMENTS } from './legal-gate';
import { MutationRunner } from './mutation-runner';
import { SessionStore } from './session-store';

describe('account forms', () => {
  const password = '  fifteen unicode characters 🔒  ';
  const token = 'B'.repeat(43);
  const api = {
    register: vi.fn<IdentityApi['register']>(),
    verifyEmail: vi.fn<IdentityApi['verifyEmail']>(),
    requestVerification: vi.fn<IdentityApi['requestVerification']>(),
    requestPasswordReset: vi.fn<IdentityApi['requestPasswordReset']>(),
    resetPassword: vi.fn<IdentityApi['resetPassword']>(),
    options: vi.fn<IdentityApi['options']>(),
  };
  const session = {
    login: vi.fn<SessionStore['login']>(),
    keep: vi.fn<SessionStore['keep']>(),
    clear: vi.fn(),
  };
  let store: AuthFormStore;
  beforeEach(() => {
    vi.resetAllMocks();
    TestBed.configureTestingModule({
      providers: [
        AuthFormStore,
        MutationRunner,
        { provide: IdentityApi, useValue: api },
        { provide: SessionStore, useValue: session },
      ],
    });
    store = TestBed.inject(AuthFormStore);
  });

  it('requires valid active fields without sending a request', async () => {
    store.configure('register');
    expect(await store.submit()).toBeNull();
    expect(store.form.controls.email.touched).toBe(true);
    expect(store.errorFor('email')).toContain('valid email');
    expect(store.errorFor('password')).toContain('15–128');
    expect(api.register).not.toHaveBeenCalled();
    expect(store.validationProblem()).toBeTruthy();
  });

  it('scores passwords for the strength meter after the API rule', () => {
    expect(passwordScore('')).toBe(0);
    expect(passwordScore('short')).toBe(0);
    expect(passwordScore('a'.repeat(15))).toBe(1);
    expect(passwordScore('Correct Horse Battery 9')).toBe(4);
  });

  it('normalizes the mailbox but preserves password whitespace and clears private inputs', async () => {
    store.configure('register');
    store.form.patchValue({ name: 'Ada', email: ' Person@Example.com ', password });
    await store.submit();
    // The name goes with the account, shown instead of its address (issue #251).
    expect(api.register).toHaveBeenCalledWith(
      { email: 'person@example.com', password, name: 'Ada' },
      expect.any(String),
    );
    expect(store.success()).toContain('If this address can receive');
    expect(store.form.controls.password.value).toBe('');
    expect(store.password()).toBe('');
  });

  it('counts password Unicode code points and rejects NUL without trimming', async () => {
    store.configure('register');
    const form = store.form;
    for (const invalid of [
      '🔒'.repeat(14),
      'a'.repeat(129),
      `fifteen characters${String.fromCharCode(0)}`,
    ]) {
      form.patchValue({ email: 'person@example.com', password: invalid });
      await store.submit();
    }
    expect(api.register).not.toHaveBeenCalled();
    form.patchValue({ password: '🔒'.repeat(15) });
    await store.submit();
    expect(api.register).toHaveBeenCalledTimes(1);
  });

  it('asks for a second factor after a refused password, then sends one proof only', async () => {
    store.form.patchValue({ email: 'person@example.com', password });
    session.login.mockRejectedValueOnce(new IdentityRequestError(401));
    expect(await store.submit()).toBe('step');
    expect(session.login).toHaveBeenLastCalledWith(
      { email: 'person@example.com', password },
      expect.any(String),
    );
    expect(store.step()).toBe('totp');
    expect(store.submission.problem()).toBeNull();
    store.form.controls.factor.setValue('123');
    expect(await store.submit()).toBeNull();
    expect(session.login).toHaveBeenCalledTimes(1);
    store.form.controls.factor.setValue(' 123456 ');
    expect(await store.submit()).toBe('/home');
    expect(session.login).toHaveBeenLastCalledWith(
      { email: 'person@example.com', password, totp: '123456' },
      expect.any(String),
    );
    expect(store.form.controls.password.value).toBe('');

    store.configure('login');
    store.form.patchValue({ email: 'person@example.com', password });
    session.login.mockRejectedValueOnce(new IdentityRequestError(401));
    await store.submit();
    store.goTo('recovery');
    store.form.controls.factor.setValue('A'.repeat(32));
    await store.submit();
    expect(session.login).toHaveBeenLastCalledWith(
      { email: 'person@example.com', password, recovery: 'a'.repeat(32) },
      expect.any(String),
    );
  });

  it('stays on the password step when the refusal is not a credentials one', async () => {
    store.form.patchValue({ email: 'person@example.com', password });
    session.login.mockRejectedValueOnce(new IdentityRequestError(429, 30));
    expect(await store.submit()).toBeNull();
    expect(store.step()).toBe('password');
    expect(store.submission.problem()).toContain('Too many attempts');
  });

  it('supports both mail requests and keeps their outcomes non-enumerating', async () => {
    for (const mode of ['request-verification', 'forgot-password'] as const) {
      store.configure(mode);
      store.form.controls.email.setValue('person@example.com');
      expect(await store.submit()).toBe(
        mode === 'forgot-password' ? '/auth/reset-password' : '/auth/verify-email',
      );
      // The next screen asks for the code; the address is offered there, never a secret.
      expect(TestBed.inject(AuthHandoff).email()).toBe('person@example.com');
      expect(store.form.controls.password.disabled).toBe(true);
    }
    expect(api.requestVerification).toHaveBeenCalledWith('person@example.com', expect.any(String));
    expect(api.requestPasswordReset).toHaveBeenCalledWith('person@example.com', expect.any(String));
  });

  it('submits codes in bodies and clears the current session only after a confirmed reset', async () => {
    store.configure('verify-email');
    store.form.controls.code.setValue(` ${token} `);
    await store.submit();
    // The registration password is required: a mailbox link alone cannot activate an account.
    expect(api.verifyEmail).not.toHaveBeenCalled();
    store.form.controls.password.setValue(password);
    await store.submit();
    expect(api.verifyEmail).toHaveBeenCalledWith({ token, password }, expect.any(String));
    expect(store.form.controls.password.value).toBe('');
    store.configure('reset-password');
    expect(store.sentTo()).toBe('');
    store.form.patchValue({ code: token, password });
    api.resetPassword.mockRejectedValueOnce(new IdentityRequestError(0));
    await store.submit();
    expect(session.clear).not.toHaveBeenCalled();
    expect(store.form.controls.password.value).toBe(password);
    await store.submit();
    expect(api.resetPassword).toHaveBeenCalledWith({ token, password }, expect.any(String));
    expect(session.clear).toHaveBeenCalledTimes(1);
    expect(store.form.controls.code.value).toBe('');
  });

  it('clears credentials on route changes/destruction and ignores stale success', async () => {
    let finish: (() => void) | undefined;
    api.register.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    store.configure('register');
    store.form.patchValue({ email: 'person@example.com', password });
    const pending = store.submit();
    store.configure('login');
    finish?.();
    expect(await pending).toBeNull();
    expect(store.success()).toBeNull();
    expect(store.form.controls.password.value).toBe('');
    store.form.controls.password.setValue(password);
    TestBed.resetTestingModule();
    expect(store.form.controls.password.value).toBe('');
  });
  describe('with terms of service set (#711)', () => {
    const terms = {
      document: 'terms',
      url: 'https://legal.example.com/terms/2',
      version: '2',
    } as const;
    const privacy = {
      document: 'privacy',
      url: 'https://legal.example.com/privacy/5',
      version: '5',
    } as const;
    beforeEach(async () => {
      api.options.mockResolvedValue({
        email: true,
        legal: { ...NO_LEGAL_DOCUMENTS, terms, privacy },
      });
      await TestBed.inject(AuthOptions).refresh();
      TestBed.tick();
    });

    it('signs up only once the terms are accepted, naming the version accepted', async () => {
      store.configure('register');
      TestBed.tick();
      expect(store.terms()).toEqual(terms);
      expect(store.privacy()).toEqual(privacy);
      store.form.patchValue({ email: 'person@example.com', password });
      expect(await store.submit()).toBeNull();
      expect(store.errorFor('terms')).toContain('Accept the terms');
      expect(api.register).not.toHaveBeenCalled();
      store.form.controls.terms.setValue(true);
      await store.submit();
      expect(api.register).toHaveBeenCalledWith(
        { email: 'person@example.com', password, termsVersion: '2' },
        expect.any(String),
      );
    });

    it('asks again when new terms came while the form was open', async () => {
      store.configure('register');
      TestBed.tick();
      store.form.patchValue({ email: 'person@example.com', password, terms: true });
      api.register.mockRejectedValueOnce(
        new IdentityRequestError(409, 0, { code: 'legal_version_changed' }),
      );
      const calls = api.options.mock.calls.length;
      await store.submit();
      expect(store.submission.problem()).toContain('document changed');
      expect(store.form.controls.terms.value).toBe(false);
      // The new version is fetched, to be shown and accepted.
      expect(api.options.mock.calls.length).toBe(calls + 1);
    });

    it('accepts only the version the box was ticked for', async () => {
      store.configure('register');
      TestBed.tick();
      store.form.patchValue({ email: 'person@example.com', password, terms: true });
      // Another version arrives while the box is ticked: it accepted version 2, not this one.
      api.options.mockResolvedValue({
        email: true,
        legal: { ...NO_LEGAL_DOCUMENTS, terms: { ...terms, version: '3' }, privacy },
      });
      await TestBed.inject(AuthOptions).refresh();
      TestBed.tick();
      expect(store.terms()?.version).toBe('3');
      expect(store.form.controls.terms.value).toBe(false);
      expect(await store.submit()).toBeNull();
      expect(api.register).not.toHaveBeenCalled();
      store.form.controls.terms.setValue(true);
      await store.submit();
      expect(api.register).toHaveBeenCalledWith(
        { email: 'person@example.com', password, termsVersion: '3' },
        expect.any(String),
      );
    });

    it('asks nothing of the other screens', async () => {
      store.configure('login');
      TestBed.tick();
      expect(store.terms()).toBeNull();
      expect(store.form.controls.terms.enabled).toBe(false);
      session.login.mockResolvedValue();
      store.form.patchValue({ email: 'person@example.com', password });
      expect(await store.submit()).toBe('/home');
    });
  });

  it('sends no version when the installation sets no terms', async () => {
    store.configure('register');
    TestBed.tick();
    expect(store.terms()).toBeNull();
    store.form.patchValue({ email: 'person@example.com', password });
    await store.submit();
    expect(api.register).toHaveBeenCalledWith(
      { email: 'person@example.com', password },
      expect.any(String),
    );
  });

  it('offers to keep an account being deleted, then keeps it with the same credentials', async () => {
    store.configure('login');
    session.login.mockRejectedValue(
      new IdentityRequestError(409, 0, {
        code: 'account_deleting',
        purgeAt: '2026-12-25T20:00:00.000Z',
      }),
    );
    store.form.patchValue({ email: 'person@example.com', password });
    expect(await store.submit()).toBeNull();
    expect(store.deletion()).toBe('2026-12-25T20:00:00.000Z');
    // Nothing is cleared: the same credentials keep the account.
    expect(store.form.controls.password.value).toBe(password);
    expect(store.submission.problem()).toBeNull();
    expect(await store.submit()).toBe('/home');
    expect(session.keep).toHaveBeenCalledWith(
      { email: 'person@example.com', password },
      expect.any(String),
    );
    expect(session.login).toHaveBeenCalledTimes(1);
  });

  it('asks for the second factor before keeping an account that has one', async () => {
    store.configure('login');
    session.login.mockRejectedValue(
      new IdentityRequestError(409, 0, {
        code: 'account_deleting',
        purgeAt: '2026-12-25T20:00:00.000Z',
      }),
    );
    session.keep.mockRejectedValueOnce(new IdentityRequestError(401));
    store.form.patchValue({ email: 'person@example.com', password });
    await store.submit();
    expect(await store.submit()).toBe('step');
    expect(store.step()).toBe('totp');
    store.form.patchValue({ factor: '123456' });
    expect(await store.submit()).toBe('/home');
    expect(session.keep).toHaveBeenLastCalledWith(
      { email: 'person@example.com', password, totp: '123456' },
      expect.any(String),
    );
  });

  it('forgets the offer when the screen starts again', async () => {
    store.configure('login');
    session.login.mockRejectedValue(new IdentityRequestError(409, 0, { code: 'account_deleting' }));
    store.form.patchValue({ email: 'person@example.com', password });
    await store.submit();
    expect(store.deletion()).toBe('');
    store.restart();
    expect(store.deletion()).toBeNull();
    // Another conflict is no offer to keep anything.
    session.login.mockRejectedValue(new IdentityRequestError(409, 0, { code: 'other' }));
    store.form.patchValue({ email: 'person@example.com', password });
    await store.submit();
    expect(store.deletion()).toBeNull();
    expect(store.submission.restartRequired()).toBe(true);
  });
});
