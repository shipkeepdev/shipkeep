import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { App } from './app';
import { appRoutes } from './app.routes';
import { IdentityApi, IdentityRequestError } from './identity/identity-api';
import { LegalGate, NO_LEGAL_DOCUMENTS } from './identity/legal-gate';

describe('App', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [
        provideRouter(appRoutes),
        {
          provide: IdentityApi,
          useValue: {
            session: vi.fn().mockRejectedValue(new IdentityRequestError(401)),
          },
        },
      ],
    }).compileComponents();
  });

  it('opens on the sign-in screen of the design when signed out', async () => {
    const fixture = TestBed.createComponent(App);
    await TestBed.inject(Router).navigateByUrl('/auth/login');
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('header a')?.textContent).toContain('Shipkeep');
    expect(compiled.querySelector('h1')?.textContent).toContain('Welcome back');
    expect(compiled.querySelector('main')?.id).toBe('main-content');
  });

  it('shows the acceptance of the current terms instead of any page until they are accepted (#711)', async () => {
    const terms = { document: 'terms', url: 'https://legal.example.com/terms/2', version: '2' };
    TestBed.overrideProvider(IdentityApi, {
      useValue: {
        session: vi.fn().mockResolvedValue({
          userId: 'fixture',
          email: 'person@example.com',
          displayName: null,
          expiresAt: '2030-01-01T00:00:00Z',
          pendingDocuments: [terms],
        }),
        options: vi.fn().mockResolvedValue({ email: true, legal: NO_LEGAL_DOCUMENTS }),
      },
    });
    const fixture = TestBed.createComponent(App);
    await TestBed.inject(Router).navigateByUrl('/auth/login');
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('h1')?.textContent).toContain('Updated terms of service');
    // The page stays, hidden and inert, so that what it held (a draft) is still there after.
    const page = compiled.querySelector('sk-auth-page');
    expect(page?.closest('[hidden]')).not.toBeNull();
    expect(page?.closest('[inert]')).not.toBeNull();
    // Accepted: the same page comes back, as it was.
    TestBed.inject(LegalGate).clear();
    await fixture.whenStable();
    expect(compiled.querySelector('sk-legal-acceptance')).toBeNull();
    expect(compiled.querySelector('sk-auth-page')).toBe(page);
    expect(page?.closest('[hidden]')).toBeNull();
    expect(page?.closest('[inert]')).toBeNull();
    expect(compiled.querySelector('h1')?.textContent).toContain('Welcome back');
  });
});
