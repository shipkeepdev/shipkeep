import { TestBed } from '@angular/core/testing';

import { IdentityRequestError } from '../identity/identity-api';
import { LegalGate } from '../identity/legal-gate';

import { OrganizationDpaNotice } from './organization-dpa-notice';
import { type OrganizationDpa, WorkspaceApi } from './workspace-api';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-0000000000ab';
const dpa = { document: 'dpa', url: 'https://legal.example.com/dpa/2', version: '2' } as const;

/** ADR 0037, section 9 (#711): an organization whose DPA changed, above each of its pages. */
describe('the notice of a new data processing agreement', () => {
  const api = {
    organizationDpa: vi.fn<WorkspaceApi['organizationDpa']>(),
    acceptDpa: vi.fn<WorkspaceApi['acceptDpa']>(),
  };

  async function render(status: OrganizationDpa, organizationId = ORG) {
    api.organizationDpa.mockResolvedValue(status);
    const fixture = TestBed.createComponent(OrganizationDpaNotice);
    fixture.componentRef.setInput('organizationId', organizationId);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const box = () => element.querySelector<HTMLInputElement>('#organization-dpa-accept');
    const button = () => element.querySelector<HTMLButtonElement>('button');
    return { fixture, element, box, button };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    TestBed.configureTestingModule({ providers: [{ provide: WorkspaceApi, useValue: api }] });
  });

  it('says nothing when the DPA is accepted, or when none is asked', async () => {
    for (const status of [
      { dpa, accepted: true, canAccept: true },
      { dpa: null, accepted: true, canAccept: true },
    ]) {
      const { element } = await render(status);
      expect(element.textContent.trim()).toBe('');
    }
  });

  it('lets an owner accept the new version for the organization', async () => {
    const { fixture, element, box, button } = await render({
      dpa,
      accepted: false,
      canAccept: true,
    });
    expect(element.querySelector('h2')?.textContent).toContain(
      'The data processing agreement changed',
    );
    const link = element.querySelector('a');
    expect(link?.getAttribute('href')).toBe(dpa.url);
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(button()?.disabled).toBe(true);
    box()?.click();
    await fixture.whenStable();
    api.acceptDpa.mockResolvedValue();
    api.organizationDpa.mockResolvedValue({ dpa, accepted: true, canAccept: true });
    button()?.click();
    await fixture.whenStable();
    expect(api.acceptDpa).toHaveBeenCalledExactlyOnceWith(ORG, '2');
    expect(element.textContent.trim()).toBe('');
  });

  it('tells other members who can lift it, and offers them nothing to tick', async () => {
    const { element, box, button } = await render({ dpa, accepted: false, canAccept: false });
    expect(element.textContent).toContain('Only an owner of this organization can accept it.');
    expect(box()).toBeNull();
    expect(button()).toBeNull();
  });

  it('shows a newer version when the accepted one is no longer current', async () => {
    const { fixture, element, box, button } = await render({
      dpa,
      accepted: false,
      canAccept: true,
    });
    box()?.click();
    await fixture.whenStable();
    api.acceptDpa.mockRejectedValue(
      new IdentityRequestError(409, 0, { code: 'legal_version_changed' }),
    );
    const next = { ...dpa, url: 'https://legal.example.com/dpa/3', version: '3' };
    api.organizationDpa.mockResolvedValue({ dpa: next, accepted: false, canAccept: true });
    button()?.click();
    await fixture.whenStable();
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('document changed');
    expect(element.querySelector('a')?.getAttribute('href')).toBe(next.url);
    expect(box()?.checked).toBe(false);
  });

  it('asks again when a change of the organization is refused for its DPA, and per organization', async () => {
    const { fixture } = await render({ dpa, accepted: true, canAccept: true });
    expect(api.organizationDpa).toHaveBeenCalledTimes(1);
    TestBed.inject(LegalGate).dpaRefused.update((count) => count + 1);
    await fixture.whenStable();
    expect(api.organizationDpa).toHaveBeenCalledTimes(2);
    fixture.componentRef.setInput('organizationId', OTHER);
    await fixture.whenStable();
    expect(api.organizationDpa).toHaveBeenLastCalledWith(OTHER);
  });

  it('accepts only for the organization and the version the box was ticked for', async () => {
    const { fixture, box, button } = await render({ dpa, accepted: false, canAccept: true });
    box()?.click();
    await fixture.whenStable();
    expect(button()?.disabled).toBe(false);
    // Another organization, waiting for the same version: its box is not ticked.
    fixture.componentRef.setInput('organizationId', OTHER);
    await fixture.whenStable();
    expect(box()?.checked).toBe(false);
    expect(button()?.disabled).toBe(true);
    // Back on the first one, a newer version: not ticked either.
    const next = { ...dpa, url: 'https://legal.example.com/dpa/3', version: '3' };
    api.organizationDpa.mockResolvedValue({ dpa: next, accepted: false, canAccept: true });
    fixture.componentRef.setInput('organizationId', ORG);
    await fixture.whenStable();
    expect(box()?.checked).toBe(false);
    const accept = button();
    if (accept) accept.disabled = false;
    accept?.click();
    await fixture.whenStable();
    expect(api.acceptDpa).not.toHaveBeenCalled();
    box()?.click();
    await fixture.whenStable();
    api.acceptDpa.mockResolvedValue();
    button()?.click();
    await fixture.whenStable();
    expect(api.acceptDpa).toHaveBeenCalledExactlyOnceWith(ORG, '3');
  });

  it('never lets an acceptance finished elsewhere replace the organization now shown', async () => {
    const { fixture, element, box, button } = await render({
      dpa,
      accepted: false,
      canAccept: true,
    });
    box()?.click();
    await fixture.whenStable();
    let finish: () => void = () => undefined;
    api.acceptDpa.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    button()?.click();
    expect(api.acceptDpa).toHaveBeenCalledExactlyOnceWith(ORG, '2');
    // The person moves to another organization, whose DPA waits too, before the answer.
    api.organizationDpa.mockResolvedValue({ dpa, accepted: false, canAccept: true });
    fixture.componentRef.setInput('organizationId', OTHER);
    await fixture.whenStable();
    const loads = api.organizationDpa.mock.calls.length;
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await fixture.whenStable();
    // Nothing more is read for the first one, and the second one's notice stays.
    expect(api.organizationDpa.mock.calls.slice(loads)).toEqual([]);
    expect(element.querySelector('h2')?.textContent).toContain(
      'The data processing agreement changed',
    );
  });
});
