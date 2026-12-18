import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { AuthHandoff } from './auth-form-store';
import { IdentityApi, IdentityRequestError } from './identity-api';
import { LegalAcceptance } from './legal-acceptance';
import { LegalGate, NO_LEGAL_DOCUMENTS } from './legal-gate';
import { SessionStore } from './session-store';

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
const session = {
  userId: 'fixture',
  email: 'person@example.com',
  displayName: null,
  expiresAt: '2030-01-01T00:00:00Z',
};

/** ADR 0037, section 9 (#711): the screen an account sees until it accepts the current terms. */
describe('acceptance of the current terms', () => {
  const api = {
    acceptTerms: vi.fn<IdentityApi['acceptTerms']>(),
    session: vi.fn<IdentityApi['session']>(),
    options: vi.fn<IdentityApi['options']>(),
    logout: vi.fn<IdentityApi['logout']>(),
    exportAccount: vi.fn<IdentityApi['exportAccount']>(),
    confirmAccountDeletion: vi.fn<IdentityApi['confirmAccountDeletion']>(),
    deleteAccount: vi.fn<IdentityApi['deleteAccount']>(),
  };
  let gate: LegalGate;

  async function render() {
    const fixture = TestBed.createComponent(LegalAcceptance);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const box = () => element.querySelector<HTMLInputElement>('#legal-accept');
    const button = (text: string) =>
      Array.from(element.querySelectorAll('button')).find((item) =>
        item.textContent.includes(text),
      );
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const type = async (selector: string, value: string) => {
      const input = element.querySelector<HTMLInputElement>(selector);
      if (!input) throw new Error(`no field ${selector}`);
      input.value = value;
      input.dispatchEvent(new Event('input'));
      await settle();
    };
    const submit = async () => {
      element.querySelector('sk-account-danger form')?.dispatchEvent(new Event('submit'));
      await settle();
    };
    /** Opens the account's own export and deletion, below the terms. */
    const leave = async () => {
      button('Not accepting?')?.click();
      await settle();
    };
    return { fixture, element, box, button, settle, type, submit, leave };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    api.options.mockResolvedValue({
      email: true,
      legal: { ...NO_LEGAL_DOCUMENTS, terms, privacy },
    });
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: IdentityApi, useValue: api }],
    });
    gate = TestBed.inject(LegalGate);
    gate.set([terms]);
    TestBed.inject(SessionStore).accept(session);
  });

  it('links the terms and the privacy policy, and accepts only once the box is ticked', async () => {
    const { fixture, element, box, button } = await render();
    expect(element.querySelector('h1')?.textContent).toContain('Updated terms of service');
    const links = Array.from(element.querySelectorAll('a[target="_blank"]'));
    expect(links.map((link) => link.getAttribute('href'))).toEqual([terms.url, privacy.url]);
    for (const link of links) expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(element.textContent).toContain('Version 2');
    // The privacy policy is information: no box for it.
    expect(element.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    const accept = button('Accept and continue');
    expect(accept?.disabled).toBe(true);
    // Even a button enabled by other means accepts nothing until the box is ticked.
    if (accept) accept.disabled = false;
    accept?.click();
    await fixture.whenStable();
    expect(api.acceptTerms).not.toHaveBeenCalled();

    api.acceptTerms.mockResolvedValue();
    box()?.click();
    await fixture.whenStable();
    expect(accept?.disabled).toBe(false);
    accept?.click();
    await fixture.whenStable();
    expect(api.acceptTerms).toHaveBeenCalledExactlyOnceWith('2');
    // Accepted: the page the account was on comes back.
    expect(gate.pending()).toEqual([]);
  });

  it('shows a newer version that came meanwhile, to be read and accepted', async () => {
    const { fixture, element, box, button } = await render();
    api.acceptTerms.mockRejectedValueOnce(
      new IdentityRequestError(409, 0, { code: 'legal_version_changed' }),
    );
    const next = { ...terms, url: 'https://legal.example.com/terms/3', version: '3' };
    api.session.mockResolvedValue({ ...session, pendingDocuments: [next] });
    box()?.click();
    await fixture.whenStable();
    button('Accept and continue')?.click();
    await fixture.whenStable();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('document changed');
    expect(gate.pending()).toEqual([next]);
    expect(element.textContent).toContain('Version 3');
    // The box was for version 2: it must be ticked again.
    expect(box()?.checked).toBe(false);
    expect(button('Accept and continue')?.disabled).toBe(true);
    api.acceptTerms.mockResolvedValue();
    box()?.click();
    await fixture.whenStable();
    button('Accept and continue')?.click();
    await fixture.whenStable();
    expect(api.acceptTerms).toHaveBeenLastCalledWith('3');
    expect(gate.pending()).toEqual([]);
  });

  it('accepts only the version the box was ticked for', async () => {
    const { fixture, element, box, button } = await render();
    box()?.click();
    await fixture.whenStable();
    expect(button('Accept and continue')?.disabled).toBe(false);
    // Another request said that a newer version waits: the box was for version 2.
    gate.set([{ ...terms, url: 'https://legal.example.com/terms/3', version: '3' }]);
    await fixture.whenStable();
    expect(element.textContent).toContain('Version 3');
    expect(box()?.checked).toBe(false);
    const accept = button('Accept and continue');
    expect(accept?.disabled).toBe(true);
    if (accept) accept.disabled = false;
    accept?.click();
    await fixture.whenStable();
    expect(api.acceptTerms).not.toHaveBeenCalled();
    api.acceptTerms.mockResolvedValue();
    box()?.click();
    await fixture.whenStable();
    button('Accept and continue')?.click();
    await fixture.whenStable();
    expect(api.acceptTerms).toHaveBeenCalledExactlyOnceWith('3');
  });

  it('offers the account’s export and deletion on demand, below the terms', async () => {
    const { element, button, leave } = await render();
    const toggle = button('Not accepting?');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-controls')).toBe('legal-account-data');
    expect(element.querySelector('sk-account-danger')).toBeNull();
    await leave();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(element.querySelector('#legal-account-data sk-account-danger')).not.toBeNull();
    // No page of an organization opens here: a sole owner deletes it after accepting the terms,
    // or asks the operator, who removes its servers with it.
    const note = element.querySelector('#legal-account-data')?.textContent ?? '';
    expect(note).toContain('Either accept the terms and delete it from its page');
    expect(note).toContain(
      'or ask the operator to delete it, servers included, at the address in the privacy policy.',
    );
    expect(element.textContent).toContain('Export my data');
    expect(element.textContent).toContain('Delete my account');
    // Accepting stays where it was, and the terms are untouched.
    expect(button('Accept and continue')).toBeDefined();
    await leave();
    // Closed again, the forms stay mounted and hidden, so a request under way keeps its outcome.
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(element.querySelector<HTMLElement>('#legal-account-data')?.hidden).toBe(true);
  });

  it('finishes a deletion that was under way when the section was closed', async () => {
    const { element, button, type, submit, leave, settle } = await render();
    vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    api.confirmAccountDeletion.mockResolvedValue('confirmation-token');
    let answer: (value: { purgeAt: string }) => void = () => undefined;
    api.deleteAccount.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await leave();
    button('Delete')?.click();
    await settle();
    await type('#confirm-name', session.email);
    element.querySelector('sk-confirm-by-name form')?.dispatchEvent(new Event('submit'));
    await settle();
    await type('#account-delete-password', 'correct horse battery staple');
    await submit();
    expect(api.deleteAccount).toHaveBeenCalledTimes(1);
    await leave();
    answer({ purgeAt: '2030-01-08T00:00:00.000Z' });
    await settle();
    expect(TestBed.inject(AuthHandoff).deleted()).toBe('2030-01-08T00:00:00.000Z');
    expect(TestBed.inject(SessionStore).state()).toBe('anonymous');
  });

  it('downloads the account’s data without accepting the terms', async () => {
    const { element, button, type, submit, leave, settle } = await render();
    api.exportAccount.mockResolvedValue('{"account":{}}');
    const create = vi.fn(() => 'blob:export');
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }));
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    try {
      await leave();
      button('Export')?.click();
      await settle();
      await type('#account-export-password', 'correct horse battery staple');
      await submit();
      expect(api.exportAccount).toHaveBeenCalledExactlyOnceWith({
        password: 'correct horse battery staple',
      });
      expect(click).toHaveBeenCalledTimes(1);
      expect(element.textContent).toContain('Your data is downloaded.');
      expect(api.acceptTerms).not.toHaveBeenCalled();
      // Still on the terms: nothing else opened.
      expect(gate.pending()).toEqual([terms]);
    } finally {
      vi.unstubAllGlobals();
      click.mockRestore();
    }
  });

  it('deletes the account without accepting the terms, then signs out', async () => {
    const { element, button, type, submit, leave, settle } = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    api.confirmAccountDeletion.mockResolvedValue('confirmation-token');
    api.deleteAccount.mockResolvedValue({ purgeAt: '2030-01-08T00:00:00.000Z' });
    await leave();
    button('Delete')?.click();
    await settle();
    await type('#confirm-name', session.email);
    element.querySelector('sk-confirm-by-name form')?.dispatchEvent(new Event('submit'));
    await settle();
    await type('#account-delete-password', 'correct horse battery staple');
    await submit();
    expect(api.confirmAccountDeletion).toHaveBeenCalledExactlyOnceWith('fixture', session.email);
    expect(api.deleteAccount).toHaveBeenCalledExactlyOnceWith({
      password: 'correct horse battery staple',
      confirmation: 'confirmation-token',
    });
    expect(api.acceptTerms).not.toHaveBeenCalled();
    // Sign-in says when it is erased; the terms are no longer asked of a signed-out page.
    expect(TestBed.inject(AuthHandoff).deleted()).toBe('2030-01-08T00:00:00.000Z');
    expect(TestBed.inject(SessionStore).state()).toBe('anonymous');
    expect(gate.pending()).toEqual([]);
    expect(navigate).toHaveBeenCalledWith('/auth/login');
  });

  it('names the organizations that hold a deletion back, without links no page here can open', async () => {
    const { element, button, type, submit, leave, settle } = await render();
    api.confirmAccountDeletion.mockResolvedValue('confirmation-token');
    api.deleteAccount.mockRejectedValue(
      new IdentityRequestError(409, 0, {
        code: 'account_sole_owner',
        organizations: [{ id: 'org-1', name: 'Acme', slug: 'acme' }],
      }),
    );
    await leave();
    button('Delete')?.click();
    await settle();
    await type('#confirm-name', session.email);
    element.querySelector('sk-confirm-by-name form')?.dispatchEvent(new Event('submit'));
    await settle();
    await type('#account-delete-password', 'correct horse battery staple');
    await submit();
    expect(element.textContent).toContain('You alone own these organizations.');
    expect(element.textContent).toContain('Acme');
    expect(element.querySelector('sk-account-danger a')).toBeNull();
    expect(TestBed.inject(SessionStore).state()).toBe('authenticated');
  });

  it('lets the account sign out instead', async () => {
    const { fixture, button } = await render();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    api.logout.mockResolvedValue();
    button('Sign out')?.click();
    await fixture.whenStable();
    expect(api.logout).toHaveBeenCalledTimes(1);
    expect(api.acceptTerms).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/auth/login');
    expect(TestBed.inject(SessionStore).state()).toBe('anonymous');
    expect(gate.pending()).toEqual([]);
  });
});
