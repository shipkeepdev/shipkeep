import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { I18n } from '../ui/i18n';

import { AccountDanger } from './account-danger';
import { AuthHandoff } from './auth-form-store';
import { IdentityApi, IdentityRequestError, type SessionProfile } from './identity-api';
import { SessionStore } from './session-store';

const USER = '01900000-0000-7000-8000-000000000009';
const ORG = '01900000-0000-7000-8000-000000000001';
const PASSWORD = 'correct horse battery staple';

describe('account danger zone', () => {
  async function render() {
    const api = {
      confirmAccountDeletion: vi.fn<IdentityApi['confirmAccountDeletion']>(() =>
        Promise.resolve('confirmation-token'),
      ),
      deleteAccount: vi.fn<IdentityApi['deleteAccount']>(() =>
        Promise.resolve({ purgeAt: '2026-12-25T20:00:00.000Z' }),
      ),
      exportAccount: vi.fn<IdentityApi['exportAccount']>(() => Promise.resolve('{"account":{}}')),
    };
    const profile: SessionProfile = {
      userId: USER,
      email: 'ada@example.com',
      displayName: null,
      expiresAt: '2026-12-19T00:00:00Z',
    };
    const session = { profile: signal<SessionProfile | null>(profile), clear: vi.fn() };
    TestBed.configureTestingModule({
      imports: [AccountDanger],
      providers: [
        provideRouter([]),
        { provide: IdentityApi, useValue: api },
        { provide: SessionStore, useValue: session },
      ],
    });
    TestBed.inject(I18n).use('en');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const fixture = TestBed.createComponent(AccountDanger);
    await fixture.whenStable();
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const button = (label: string) =>
      [...element.querySelectorAll('button')].find(
        (b) => b.textContent.trim() === label,
      ) as HTMLButtonElement;
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const type = async (selector: string, value: string) => {
      const input = element.querySelector(selector) as HTMLInputElement;
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await settle();
    };
    const submit = async () => {
      (element.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
      await settle();
    };
    return { api, session, navigate, element, button, settle, type, submit };
  }

  it('deletes the account after the address typed and a fresh password, then signs out', async () => {
    const { api, session, navigate, element, button, settle, type, submit } = await render();
    button('Delete').click();
    await settle();
    // The address must be typed exactly before anything is sent.
    await type('#confirm-name', 'Ada@example.com');
    expect(button('Continue').disabled).toBe(true);
    await type('#confirm-name', 'ada@example.com');
    await submit();
    expect(api.confirmAccountDeletion).not.toHaveBeenCalled();
    await type('#account-delete-password', PASSWORD);
    await type('#account-delete-code', '123456');
    await submit();
    expect(api.confirmAccountDeletion).toHaveBeenCalledWith(USER, 'ada@example.com');
    expect(api.deleteAccount).toHaveBeenCalledWith({
      password: PASSWORD,
      totp: '123456',
      confirmation: 'confirmation-token',
    });
    expect(TestBed.inject(AuthHandoff).deleted()).toBe('2026-12-25T20:00:00.000Z');
    expect(session.clear).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/auth/login');
    expect(element.textContent).not.toContain(PASSWORD);
  });

  it('names the organizations the account alone owns when the server refuses', async () => {
    const { api, session, navigate, element, button, settle, type, submit } = await render();
    api.deleteAccount.mockRejectedValue(
      new IdentityRequestError(409, 0, {
        code: 'account_sole_owner',
        organizations: [{ id: ORG, name: 'Acme', slug: 'acme' }],
      }),
    );
    button('Delete').click();
    await settle();
    await type('#confirm-name', 'ada@example.com');
    await submit();
    await type('#account-delete-password', PASSWORD);
    await submit();
    expect(element.textContent).toContain('You alone own these organizations.');
    const link = element.querySelector('a') as HTMLAnchorElement;
    expect(link.textContent.trim()).toBe('Acme');
    expect(link.getAttribute('href')).toBe(`/orgs/${ORG}/organization?section=danger`);
    expect(session.clear).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('exports the account as a JSON download with a fresh password', async () => {
    const { api, element, button, settle, type, submit } = await render();
    const create = vi.fn(() => 'blob:export');
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    button('Export').click();
    await settle();
    await type('#account-export-password', PASSWORD);
    await submit();
    expect(api.exportAccount).toHaveBeenCalledWith({ password: PASSWORD });
    expect(create).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:export');
    expect(element.textContent).toContain('Your data is downloaded.');
    vi.unstubAllGlobals();
    click.mockRestore();
  });
});
