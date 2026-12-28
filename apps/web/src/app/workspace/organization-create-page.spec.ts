import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';

import { AuthOptions } from '../identity/auth-options';
import { IdentityApi, IdentityRequestError } from '../identity/identity-api';
import { NO_LEGAL_DOCUMENTS } from '../identity/legal-gate';
import { ShellContext } from '../shell/shell-context';

import { OrganizationCreatePage } from './organization-create-page';
import { WorkspaceApi } from './workspace-api';

const dpa = { document: 'dpa', url: 'https://legal.example.com/dpa/1', version: '1' } as const;
const stamp = { createdAt: '2026-12-18T12:00:00Z', updatedAt: '2026-12-18T12:00:00Z' };
const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';

/** ADR 0037, section 9 (#711): the creator of an organization accepts the DPA for it. */
describe('creating an organization', () => {
  const workspace = {
    organizationAllowance: vi.fn<WorkspaceApi['organizationAllowance']>(),
    createOrganization: vi.fn<WorkspaceApi['createOrganization']>(),
  };
  const identity = { options: vi.fn<IdentityApi['options']>() };

  async function render() {
    const fixture = TestBed.createComponent(OrganizationCreatePage);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const type = (selector: string, value: string) => {
      const input = element.querySelector<HTMLInputElement>(selector);
      if (!input) throw new Error(`missing ${selector}`);
      input.value = value;
      input.dispatchEvent(new Event('input'));
    };
    type('#organization-name', 'Acme');
    type('#organization-slug', 'acme');
    type('#organization-password', 'correct horse organization fixture');
    await fixture.whenStable();
    const submit = () => element.querySelector<HTMLButtonElement>('button[type="submit"]');
    const box = () => element.querySelector<HTMLInputElement>('#organization-dpa');
    return { fixture, element, submit, box };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    workspace.organizationAllowance.mockRejectedValue(new Error('unread'));
    workspace.createOrganization.mockResolvedValue({
      organization: { id: ORG, name: 'Acme', slug: 'acme', suspensionReason: null, ...stamp },
      session: {
        userId: 'fixture',
        email: 'person@example.com',
        displayName: null,
        expiresAt: '2030-01-01T00:00:00Z',
      },
    });
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: WorkspaceApi, useValue: workspace },
        { provide: IdentityApi, useValue: identity },
        { provide: ShellContext, useValue: { invalidate: vi.fn() } },
      ],
    });
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  });

  it('asks for nothing more when the installation sets no DPA', async () => {
    identity.options.mockResolvedValue({ email: true, legal: NO_LEGAL_DOCUMENTS });
    const { fixture, submit, box } = await render();
    expect(box()).toBeNull();
    submit()?.click();
    await fixture.whenStable();
    expect(workspace.createOrganization).toHaveBeenCalledWith(
      { name: 'Acme', slug: 'acme', password: 'correct horse organization fixture' },
      expect.any(String),
    );
  });

  it('creates it only once the DPA is accepted, naming the version accepted', async () => {
    identity.options.mockResolvedValue({ email: true, legal: { ...NO_LEGAL_DOCUMENTS, dpa } });
    const { fixture, element, submit, box } = await render();
    const link = element.querySelector('a[target="_blank"]');
    expect(link?.getAttribute('href')).toBe(dpa.url);
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(submit()?.disabled).toBe(true);
    box()?.click();
    await fixture.whenStable();
    expect(submit()?.disabled).toBe(false);
    submit()?.click();
    await fixture.whenStable();
    expect(workspace.createOrganization).toHaveBeenCalledWith(
      {
        name: 'Acme',
        slug: 'acme',
        password: 'correct horse organization fixture',
        dpaVersion: '1',
      },
      expect.any(String),
    );
  });

  it('asks again when a new DPA came while the form was open', async () => {
    identity.options.mockResolvedValue({ email: true, legal: { ...NO_LEGAL_DOCUMENTS, dpa } });
    const { fixture, element, submit, box } = await render();
    box()?.click();
    await fixture.whenStable();
    workspace.createOrganization.mockRejectedValueOnce(
      new IdentityRequestError(409, 0, { code: 'legal_version_changed' }),
    );
    identity.options.mockResolvedValue({
      email: true,
      legal: { ...NO_LEGAL_DOCUMENTS, dpa: { ...dpa, version: '2' } },
    });
    const calls = identity.options.mock.calls.length;
    submit()?.click();
    await fixture.whenStable();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('document changed');
    expect(box()?.checked).toBe(false);
    expect(identity.options.mock.calls.length).toBe(calls + 1);
    expect(submit()?.disabled).toBe(true);
  });

  it('accepts only the version the box was ticked for', async () => {
    identity.options.mockResolvedValue({ email: true, legal: { ...NO_LEGAL_DOCUMENTS, dpa } });
    const { fixture, submit, box } = await render();
    box()?.click();
    await fixture.whenStable();
    expect(submit()?.disabled).toBe(false);
    // The page asks the installation again, and another version is now the current one.
    identity.options.mockResolvedValue({
      email: true,
      legal: { ...NO_LEGAL_DOCUMENTS, dpa: { ...dpa, version: '2' } },
    });
    await TestBed.inject(AuthOptions).refresh();
    await fixture.whenStable();
    expect(box()?.checked).toBe(false);
    expect(submit()?.disabled).toBe(true);
    box()?.click();
    await fixture.whenStable();
    submit()?.click();
    await fixture.whenStable();
    expect(workspace.createOrganization).toHaveBeenCalledWith(
      expect.objectContaining({ dpaVersion: '2' }),
      expect.any(String),
    );
  });
});
