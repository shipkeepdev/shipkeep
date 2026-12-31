import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { I18n } from '../ui/i18n';

import { DeliveryApi, type Release } from './delivery-api';
import { ReleaseHistory } from './release-history';

const environment = {
  organizationId: '0190f5a8-7b1c-7e2d-8f3a-0000000000aa',
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc',
};

/** Three releases, newest first: #3 changed the port, #2 kept #1's configuration. */
const releases = [
  {
    id: 'r3',
    number: 3,
    image: 'nginx:1.27',
    config: { run: { port: 8080 } },
    createdAt: '2026-11-09T12:00:00Z',
  },
  {
    id: 'r2',
    number: 2,
    image: 'nginx:1.27',
    config: { run: { port: 80 } },
    createdAt: '2026-11-08T12:00:00Z',
  },
  {
    id: 'r1',
    number: 1,
    image: 'nginx:1.27',
    config: { run: { port: 80 } },
    createdAt: '2026-11-07T12:00:00Z',
  },
] as unknown as readonly Release[];

async function mount(language: 'en' | 'fr') {
  const api = { releases: () => Promise.resolve(releases) };
  TestBed.configureTestingModule({ providers: [{ provide: DeliveryApi, useValue: api }] });
  TestBed.inject(I18n).use(language);
  const fixture = TestBed.createComponent(ReleaseHistory);
  fixture.componentRef.setInput('environment', environment);
  fixture.componentRef.setInput('applicationId', '0190f5a8-7b1c-7e2d-8f3a-0000000000dd');
  fixture.componentRef.setInput('revision', 0);
  fixture.detectChanges();
  for (let i = 0; i < 4; i++) {
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const buttons = () => [...root.querySelectorAll('button')];
  return { fixture, root, buttons };
}

describe('release history comparison toggles (#1033)', () => {
  afterEach(() => {
    // The next spec file starts in English again.
    localStorage.removeItem('shipkeep-lang');
  });

  it('names each toggle with its release, in English and French', async () => {
    const { fixture, root, buttons } = await mount('en');
    // The oldest release has nothing to compare with, so it has no toggle.
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Show changes in release 3',
      'Show changes in release 2',
    ]);
    expect(buttons().every((b) => b.getAttribute('aria-controls') === null)).toBe(true);

    buttons()[0]?.click();
    fixture.detectChanges();
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Hide changes in release 3',
      'Show changes in release 2',
    ]);
    expect(buttons()[0]?.getAttribute('aria-controls')).toBe('release-changes-r3');
    expect(root.querySelector('#release-changes-r3')?.textContent).toContain('port');

    // Opening the other comparison closes this one and renames both buttons.
    buttons()[1]?.click();
    fixture.detectChanges();
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Show changes in release 3',
      'Hide changes in release 2',
    ]);
    expect(buttons()[0]?.getAttribute('aria-controls')).toBeNull();
    expect(buttons()[1]?.getAttribute('aria-controls')).toBe('release-changes-r2');
    expect(root.querySelector('#release-changes-r2')?.textContent).toContain('Same configuration.');
  });

  it('names the toggles in French', async () => {
    const { buttons } = await mount('fr');
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([
      'Afficher les changements de la version 3',
      'Afficher les changements de la version 2',
    ]);
  });
});
