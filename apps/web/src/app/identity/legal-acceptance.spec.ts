import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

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
    return { fixture, element, box, button };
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
