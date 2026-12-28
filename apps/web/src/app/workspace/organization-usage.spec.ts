import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding, withRouterConfig } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { appRoutes } from '../app.routes';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { I18n } from '../ui/i18n';

import { size } from './organization-usage';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const ORG_PATH = `/api/v1/organizations/${ORG}`;
const stamp = { createdAt: '2026-11-05T12:00:00Z', updatedAt: '2026-11-07T09:30:00Z' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const limited = [
  { quota: 'servers', used: 3, limit: 3, remaining: 0 },
  {
    quota: 'registry',
    used: 1.5 * 1024 ** 3,
    limit: 5 * 1024 ** 3,
    remaining: 3.5 * 1024 ** 3,
    measuredAt: '2026-12-18T02:31:00Z',
  },
  {
    quota: 'logs',
    used: 600 * 1024 ** 2,
    limit: 512 * 1024 ** 2,
    remaining: 0,
    reachedAt: '2026-12-18T14:05:00Z',
  },
  { quota: 'deployments', used: 4, limit: 30, remaining: 26 },
  { quota: 'api_requests', used: 12, limit: null, remaining: null },
];

/** ADR 0037, sections 6 and 7: what the interface says of quotas. */
describe('the usage of an organization and the allowance of an account', () => {
  let harness: RouterTestingHarness;
  let usage: Response | (() => Response);
  let allowance: Response;

  beforeEach(async () => {
    usage = json({ quotas: limited });
    allowance = json({ owned: 1, limit: 3, remaining: 2 });
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          appRoutes,
          withComponentInputBinding(),
          withRouterConfig({ paramsInheritanceStrategy: 'always' }),
        ),
        {
          provide: IDENTITY_FETCH,
          useValue: (request: Request) => {
            const path = new URL(request.url).pathname;
            if (path === `${ORG_PATH}/usage`)
              return Promise.resolve(typeof usage === 'function' ? usage() : usage.clone());
            if (path === ORG_PATH)
              return Promise.resolve(json({ id: ORG, name: 'Acme', slug: 'acme', ...stamp }));
            if (path === '/api/v1/account/organization-allowance')
              return Promise.resolve(allowance.clone());
            if (path === '/api/v1/auth/session')
              return Promise.resolve(
                json({
                  user: { id: 'u', email: 'owner@example.com', displayName: null },
                  expiresAt: '2026-12-31T00:00:00Z',
                }),
              );
            return Promise.resolve(json({ items: [], nextCursor: null }));
          },
        },
      ],
    });
    harness = await RouterTestingHarness.create();
  });

  function element(): HTMLElement {
    const element = harness.routeNativeElement;
    if (!element) throw new Error('missing route');
    return element;
  }
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
  }
  const text = () => element().textContent.replace(/\s+/g, ' ');

  it('shows each quota with its usage, its limit and how full it is', async () => {
    await harness.navigateByUrl(`/orgs/${ORG}/organization?section=usage`);
    await settle();
    expect(text()).toContain('Servers');
    expect(text()).toContain('3 of 3');
    expect(text()).toContain('1.5 GiB of 5 GiB');
    expect(text()).toContain('600 MiB of 512 MiB');
    expect(text()).toContain('4 of 30');
    expect(text()).toContain('12 · no limit');
    expect(text()).toContain('newer lines are not kept today');
    expect(text()).toContain('Measured');
    const meters = [...element().querySelectorAll('[role="meter"]')];
    expect(meters.map((meter) => meter.getAttribute('aria-valuenow'))).toEqual([
      '100',
      '30',
      '100',
      '13',
    ]);
    // Full quotas are marked; a quota without a limit has no meter.
    expect(meters[0]?.querySelector('span')?.classList.contains('bg-coral')).toBe(true);
    expect(meters[1]?.querySelector('span')?.classList.contains('bg-mute2')).toBe(true);
  });

  it('says so when the usage cannot be read, without the server text', async () => {
    usage = json({ status: 404, code: 'resource_not_found', detail: 'secret detail' }, 404);
    await harness.navigateByUrl(`/orgs/${ORG}/organization?section=usage`);
    await settle();
    expect(element().querySelector('[role="alert"]')?.textContent).toContain(
      'This item is no longer available.',
    );
    expect(text()).not.toContain('secret detail');
  });

  it('reads in French', async () => {
    TestBed.inject(I18n).use('fr');
    try {
      await harness.navigateByUrl(`/orgs/${ORG}/organization?section=usage`);
      await settle();
      expect(text()).toContain('1,5 Gio sur 5 Gio');
      expect(text()).toContain('Stockage du registre');
    } finally {
      TestBed.inject(I18n).use('en');
    }
  });

  it('says how many organizations the account may still create, and stops it at its limit', async () => {
    await harness.navigateByUrl('/orgs/new');
    await settle();
    expect(text()).toContain('You may create 2 more organizations on this installation.');
    allowance = json({ owned: 3, limit: 3, remaining: 0 });
    await harness.navigateByUrl('/account');
    await harness.navigateByUrl('/orgs/new');
    await settle();
    expect(text()).toContain('Your account owns as many organizations as it may');
    const submit = [...element().querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent.trim() === 'Create organization',
    );
    expect(submit?.disabled).toBe(true);
    // Without a limit, nothing is said.
    allowance = json({ owned: 3, limit: null, remaining: null });
    await harness.navigateByUrl('/account');
    await harness.navigateByUrl('/orgs/new');
    await settle();
    expect(text()).not.toContain('more organization');
    expect(text()).not.toContain('as many organizations');
  });
});

describe('size', () => {
  it('reads a size in its largest binary unit', () => {
    expect(size(0)).toEqual({ value: 0, unit: 'B', digits: 0 });
    expect(size(1023)).toEqual({ value: 1023, unit: 'B', digits: 0 });
    expect(size(1536)).toEqual({ value: 1.5, unit: 'KiB', digits: 1 });
    expect(size(512 * 1024 ** 2)).toEqual({ value: 512, unit: 'MiB', digits: 0 });
    expect(size(5 * 1024 ** 3)).toEqual({ value: 5, unit: 'GiB', digits: 0 });
    expect(size(3 * 1024 ** 5)).toEqual({ value: 3072, unit: 'TiB', digits: 0 });
    expect(size(-5)).toEqual({ value: 0, unit: 'B', digits: 0 });
  });
});
