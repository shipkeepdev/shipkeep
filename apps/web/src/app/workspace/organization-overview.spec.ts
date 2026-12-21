import { TestBed } from '@angular/core/testing';
import {
  provideRouter,
  Router as RouterToken,
  withComponentInputBinding,
  withRouterConfig,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { appRoutes } from '../app.routes';
import { DATABASE } from '../data/database-view.spec-helpers';
import { DEFAULT_VOLUME } from '../delivery/volume-view.spec-helpers';
import { IDENTITY_FETCH } from '../identity/identity-api';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const PROJECT = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const ENV = '0190f5a8-7b1c-7e2d-8f3a-0000000000cc';
const APP = '0190f5a8-7b1c-7e2d-8f3a-0000000000dd';
const O = `/api/v1/organizations/${ORG}`;
const E = `${O}/projects/${PROJECT}/environments/${ENV}`;
const stamp = { createdAt: '2026-11-07T12:00:00Z', updatedAt: '2026-11-07T12:00:00Z' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const page = (items: unknown[]) => json({ items, nextCursor: null });
const node = (name: string, status: string) => ({
  id: name,
  name,
  status,
  labels: {},
  facts: {},
  leaseEpoch: 1,
  createdAt: stamp.createdAt,
  lastHeartbeatAt: null,
});

describe('organization overview', () => {
  let harness: RouterTestingHarness;
  let routes: Partial<Record<string, () => Response>>;

  beforeEach(async () => {
    routes = {
      [`GET ${O}`]: () => json({ id: ORG, name: 'Acme', slug: 'acme', ...stamp }),
      [`GET ${O}/projects`]: () =>
        page([{ id: PROJECT, organizationId: ORG, name: 'Billing', slug: 'billing', ...stamp }]),
      [`GET ${O}/projects/${PROJECT}/environments`]: () =>
        page([{ id: ENV, organizationId: ORG, projectId: PROJECT, name: 'production', ...stamp }]),
      [`GET ${E}/applications`]: () => page([{ id: APP, name: 'storefront' }]),
      [`GET ${E}/applications/${APP}/deployments`]: () =>
        page([
          {
            id: 'd2',
            releaseId: 'r2',
            state: 'failed',
            trigger: 'manual',
            error: 'No node can run replica 1 of 1 (no nodes).',
            startedAt: '2026-11-07T12:00:00Z',
            finishedAt: '2026-11-07T12:00:05Z',
          },
          {
            id: 'd1',
            releaseId: 'r1',
            state: 'succeeded',
            trigger: 'manual',
            error: null,
            startedAt: '2026-11-06T12:00:00Z',
            finishedAt: '2026-11-06T12:01:00Z',
          },
        ]),
      [`GET ${O}/nodes`]: () => page([]),
      [`GET ${O}/audit-events`]: () =>
        page([
          {
            id: 'a1',
            action: 'deployment.failed',
            actorKind: 'system',
            actorId: null,
            targetType: 'deployment',
            targetId: 'd2',
            createdAt: stamp.createdAt,
          },
        ]),
    };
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
            const answer = routes[`${request.method} ${new URL(request.url).pathname}`];
            return Promise.resolve(answer ? answer() : json({}, 404));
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
  async function open(): Promise<void> {
    await harness.navigateByUrl(`/orgs/${ORG}`);
    for (let i = 0; i < 8; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
  }
  const stat = (label: string) =>
    [...element().querySelectorAll('ul[aria-label="Summary"] li')]
      .find((item) => item.textContent.includes(label))
      ?.textContent.replace(/\s+/g, ' ');
  const section = (id: string) =>
    element().querySelector(`[aria-labelledby="${id}"]`)?.textContent.replace(/\s+/g, ' ') ?? '';

  it('summarizes what the API reports and says what is failing', async () => {
    await open();
    expect(stat('Apps live')).toContain('1 failing');
    expect(stat('Apps live')).toMatch(/0\s*\/\s*1/);
    expect(stat('Servers ready')).toMatch(/0\s*\/\s*0/);
    expect(section('recent-title')).toContain('storefront');
    expect(section('alerts-title')).toContain('storefront: deployment failed');
    expect(section('alerts-title')).toContain('No node can run replica 1 of 1');
    expect(section('activity-title')).toContain('deployment.failed');
  });

  it('has a menu that leads to what works, or says in words what is coming', async () => {
    await open();
    const pages = [
      ...document.querySelectorAll<HTMLAnchorElement>(
        '#dashboard-menu nav:not([aria-label=Projects]) a',
      ),
    ].map(
      (link) =>
        [link.textContent.replace(/\d+/g, '').trim(), link.getAttribute('href') ?? ''] as const,
    );
    // No server yet: First start comes first, for someone who arrives.
    expect(pages.map(([label]) => label)).toEqual([
      'First start',
      'Overview',
      'Applications',
      'Servers',
      'Databases',
      'Audit log',
      'Members & access',
      'Projects',
      'Organization',
      'Integrations',
      'Observability',
      'Previews',
      'Shared variables',
      'Notifications',
    ]);
    for (const [label, href] of [...pages, ['New resource', `/orgs/${ORG}/new`]] as const) {
      await harness.navigateByUrl(href);
      await harness.fixture.whenStable();
      harness.fixture.detectChanges();
      expect(element().querySelector('h1'), label).not.toBeNull();
      // What is planned is told in words: no number, no table, no chart that nothing measured.
      const page = element().querySelector('sk-coming-soon-page');
      expect(!!page, label).toBe(
        ['Observability', 'Previews', 'Shared variables', 'Notifications'].includes(label),
      );
      if (!page) continue;
      expect(page.textContent, label).toContain('Coming soon');
      expect(page.textContent, label).not.toMatch(/\d/);
      expect(page.querySelector('button, table, svg.chart, a'), label).toBeNull();
    }
  });

  it('never says that every application runs while one is not live', async () => {
    const deployment = (state: string) => () =>
      page([
        {
          id: 'd1',
          releaseId: 'r1',
          state,
          trigger: 'manual',
          error: null,
          startedAt: stamp.createdAt,
          finishedAt: null,
        },
      ]);
    routes[`GET ${E}/applications/${APP}/deployments`] = deployment('queued');
    await open();
    expect(stat('Apps live')).toContain('1 not live');
    routes[`GET ${E}/applications/${APP}/deployments`] = deployment('succeeded');
    await harness.navigateByUrl(`/orgs/${ORG}/new`);
    await open();
    expect(stat('Apps live')).toContain('Every application runs its last release');
  });

  it('charts the requests measured for the organization, never a sample', async () => {
    const t0 = 1_795_000_000;
    routes[`GET ${O}/metrics`] = () =>
      json({
        kept: true,
        range: '24h',
        stepSeconds: 300,
        from: new Date(t0 * 1000).toISOString(),
        to: new Date((t0 + 600) * 1000).toISOString(),
        requests: [
          {
            labels: { status: '2xx' },
            points: [
              { t: t0, v: 2 },
              { t: t0 + 300, v: 2 },
            ],
          },
        ],
        duration: [{ labels: {}, points: [{ t: t0, v: 0.012 }] }],
        totalRequests: 1234,
        meanSeconds: 0.012,
        partial: false,
      });
    await open();
    const chart = () => element().querySelector('sk-requests-chart')?.textContent ?? '';
    // The totals of the whole period, as the API reads them.
    expect(chart()).toContain('1.2k');
    expect(chart()).toContain('mean 12 ms');
    expect(chart()).not.toContain('Preview');
    expect(element().querySelectorAll('sk-requests-chart svg path').length).toBe(2);
  });

  it('says so when the organization has no request measured yet', async () => {
    routes[`GET ${O}/metrics`] = () =>
      json({
        kept: true,
        range: '24h',
        stepSeconds: 300,
        from: '2026-11-20T00:00:00Z',
        to: '2026-11-21T00:00:00Z',
        requests: [],
        duration: [],
        totalRequests: 0,
        meanSeconds: null,
        partial: false,
      });
    await open();
    expect(element().querySelector('sk-requests-chart')?.textContent).toContain(
      'No requests measured in this period yet.',
    );
  });

  it('keeps the totals when the chart has no step yet, and says when they cover a part', async () => {
    routes[`GET ${O}/metrics`] = () =>
      json({
        kept: true,
        range: '24h',
        stepSeconds: 300,
        from: '2026-11-20T00:00:00Z',
        to: '2026-11-21T00:00:00Z',
        requests: [],
        duration: [],
        totalRequests: 42,
        meanSeconds: 0.002,
        partial: true,
      });
    await open();
    const chart = element().querySelector('sk-requests-chart')?.textContent ?? '';
    expect(chart).toContain('42');
    expect(chart).toContain('mean 2.0 ms');
    expect(chart).toContain('Requests measured in the last minutes are charted at the next step.');
    expect(chart).toContain('These figures cover part of the environments you can read.');
  });

  it('gives each count of the summary its own form', async () => {
    await open();
    expect(element().querySelector('.page-sub')?.textContent.trim()).toBe(
      '1 project · 1 environment · 0 servers',
    );
  });

  it('says what to do next when no server is connected, and not otherwise', async () => {
    await open();
    expect(element().querySelector('.next-step')?.textContent).toContain('No server connected');
    expect(element().querySelector('.next-step a')?.getAttribute('href')).toBe(
      `/orgs/${ORG}/servers`,
    );

    routes[`GET ${O}/nodes`] = () => page([node('edge-1', 'ready'), node('edge-2', 'down')]);
    await harness.navigateByUrl('/orgs');
    await open();
    expect(element().querySelector('.next-step')).toBeNull();
    expect(stat('Servers ready')).toMatch(/1\s*\/\s*2/);
    expect(section('alerts-title')).toContain('edge-2 down');
  });

  it('never counts the machine of the control plane as a server for applications (ADR 0028)', async () => {
    const panel = { ...node('panel-1', 'ready'), facts: { role: 'control-plane-only' } };
    routes[`GET ${O}/nodes`] = () => page([panel]);
    await open();
    expect(stat('Servers ready')).toMatch(/0\s*\/ 0/);
    expect(stat('Servers ready')).toContain('None for applications yet');
    const servers = section('servers-title');
    expect(servers).toContain('Runs the control plane, no application');
    expect(servers).toContain('Applications need a server of their own.');
    expect(element().querySelector('.next-step a')?.getAttribute('href')).toBe(
      `/orgs/${ORG}/servers`,
    );
    // Nor is the first server added yet.
    await harness.navigateByUrl(`/orgs/${ORG}/onboarding`);
    for (let i = 0; i < 8; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
    expect(element().querySelector('[aria-current=step]')?.textContent).toContain(
      'Add your first server',
    );

    routes[`GET ${O}/nodes`] = () => page([panel, node('edge-1', 'ready')]);
    await open();
    expect(stat('Servers ready')).toMatch(/1\s*\/ 1/);
    expect(section('servers-title')).not.toContain('Applications need a server of their own.');
  });

  it('warns about full volumes and disks (ADR 0038)', async () => {
    const GIB = 2 ** 30;
    const disk = (name: string, status: string, free: number) => ({
      ...node(name, status),
      facts: { disk_bytes: 100 * GIB, disk_free_bytes: free * GIB },
    });
    routes[`GET ${O}/nodes`] = () =>
      page([
        disk('edge-1', 'ready', 14),
        disk('edge-2', 'ready', 60),
        disk('edge-3', 'removed', 1),
      ]);
    const volume = (name: string, used: number) => ({
      ...DEFAULT_VOLUME,
      id: name,
      name,
      usedBytes: used * GIB,
      usage: used > 5 ? 'over' : 'high',
      application: { id: APP, name: 'storefront' },
      database: null,
      project: { id: PROJECT, name: 'Billing' },
      environment: { id: ENV, name: 'production' },
    });
    const items = [
      volume('uploads', 6),
      ...[1, 2, 3, 4, 5, 6].map((n) => volume(`v${String(n)}`, 4.2)),
    ];
    routes[`GET ${O}/volumes`] = () => json({ items, truncated: false });
    await open();
    const alerts = section('alerts-title');
    expect(alerts).toContain('storefront · uploads: volume past its size');
    expect(alerts).toContain('6 GiB of 5 GiB · edge-1 takes nothing new');
    expect(alerts).toContain('storefront · v1: volume 84 % full');
    // Five are named, the others counted.
    expect(alerts).not.toContain('storefront · v5');
    expect(alerts).toContain('2 more volumes from 80 % of their size');
    expect(alerts).toContain('edge-1: disk 86 % full');
    expect(alerts).toContain('14 GiB left of 100 GiB');
    expect(alerts).not.toContain('edge-2: disk');
    expect(alerts).not.toContain('edge-3: disk');
  });

  describe('backups of databases and volumes (ADR 0038, section 6)', () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const schedule = {
      cron: '0 2 * * *',
      keep: 14,
      retention: 'shipkeep' as const,
      nextRunAt: ago(-9),
      skipped: null,
    };
    const base = (
      name: string,
      level: 'current' | 'late' | 'never' | 'unscheduled',
      hours: number | null,
      planned = true,
    ) => ({
      ...DATABASE,
      id: name,
      name,
      backup: {
        lastSucceededAt: hours === null ? null : ago(hours),
        underway: false,
        level,
        schedule: planned ? schedule : null,
      },
      project: { id: PROJECT, name: 'Billing' },
      environment: { id: ENV, name: 'production' },
    });
    const answer = (items: readonly unknown[], truncated = false) => {
      routes[`GET ${O}/databases`] = () => json({ items, truncated });
    };
    const volume = (
      name: string,
      level: 'current' | 'late' | 'never',
      hours: number | null,
      planned = true,
    ) => ({
      ...base(name, level, hours, planned),
      ...DEFAULT_VOLUME,
      id: name,
      name,
      application: { id: APP, name: 'storefront' },
      database: null,
      restore: null,
    });
    const mount = (items: readonly unknown[], truncated = false) => {
      routes[`GET ${O}/application-volumes`] = () => json({ items, truncated });
    };
    beforeEach(() => {
      mount([]);
    });

    it('counts those on time, with the age of the last one', async () => {
      answer([base('a', 'current', 30), base('b', 'current', 8)]);
      await open();
      expect(stat('Backups')).toMatch(/2\s*\/ 2/);
      expect(stat('Backups')).toContain('on time');
      expect(stat('Backups')).toContain('the last one 8 h ago');
      expect(section('alerts-title')).not.toContain('backup late');
    });

    it('says in red which ones are late, five by name', async () => {
      answer([
        base('ok', 'current', 8),
        base('never-one', 'late', null),
        ...[1, 2, 3, 4, 5].map((n) => base(`late-${String(n)}`, 'late', 80)),
      ]);
      await open();
      expect(stat('Backups')).toMatch(/1\s*\/ 7/);
      expect(stat('Backups')).toContain('6 late');
      const alerts = section('alerts-title');
      expect(alerts).toContain('never-one: backup late');
      expect(alerts).toContain('Billing · production · not backed up');
      expect(alerts).toContain('Billing · production · the last one 3 d ago');
      expect(alerts).not.toContain('late-5: backup late');
      expect(alerts).toContain('Other databases with a late backup: 1');
    });

    it('asks for a schedule where there is none', async () => {
      answer([base('a', 'current', 8), base('b', 'unscheduled', 90, false)], true);
      await open();
      expect(stat('Backups')).toContain('1 to schedule');
      expect(stat('Backups')).toMatch(/1\s*\/ 2\+/);
    });

    it('never says "on time" of a first backup that has not come yet', async () => {
      answer([base('a', 'never', null), base('b', 'never', null)]);
      await open();
      expect(stat('Backups')).toMatch(/0\s*\/ 2/);
      expect(stat('Backups')).toContain('2 to come');
      expect(stat('Backups')).not.toContain('on time');
      expect(section('alerts-title')).not.toContain('backup late');
    });

    it('says that there is nothing to back up', async () => {
      answer([]);
      await open();
      expect(stat('Backups')).toContain('Nothing to back up yet');
    });

    it('treats a volume like a database: late ones in red, five by name', async () => {
      answer([base('orders', 'current', 8)]);
      mount([
        volume('uploads', 'late', 80),
        volume('media', 'late', null),
        ...[1, 2, 3, 4].map((n) => volume(`v${String(n)}`, 'late', 80)),
        volume('avatars', 'current', 2),
        volume('cache', 'never', null, false),
      ]);
      await open();
      expect(stat('Backups')).toMatch(/2\s*\/ 9/);
      expect(stat('Backups')).toContain('6 late');
      expect(stat('Backups')).toContain('the last one 2 h ago');
      const alerts = section('alerts-title');
      expect(alerts).toContain('storefront · uploads: backup late');
      expect(alerts).toContain('Billing · production · the last one 3 d ago');
      expect(alerts).toContain('storefront · media: backup late');
      expect(alerts).toContain('Billing · production · not backed up');
      expect(alerts).not.toContain('v4: backup late');
      expect(alerts).toContain('Other volumes with a late backup: 1');
      expect(alerts).not.toContain('Other databases');
      expect(alerts).not.toContain('cache: backup late');
    });

    it('asks for the schedule of a volume too, and counts past what is listed', async () => {
      answer([base('orders', 'current', 8)]);
      mount([volume('cache', 'never', null, false)], true);
      await open();
      expect(stat('Backups')).toContain('1 to schedule');
      expect(stat('Backups')).toMatch(/1\s*\/ 2\+/);
    });

    it('never calls anything fine when the volumes could not be read', async () => {
      answer([base('orders', 'current', 8)]);
      routes[`GET ${O}/application-volumes`] = () => json({}, 500);
      await open();
      expect(stat('Backups')).toContain('The volumes could not be read');
      expect(stat('Backups')).not.toContain('on time');
      expect(section('alerts-title')).toContain('The volumes could not be read');
      expect(section('alerts-title')).not.toContain('Nothing needs attention.');
    });

    it('never calls anything fine when the databases could not be read', async () => {
      routes[`GET ${O}/databases`] = () => json({}, 500);
      await open();
      expect(stat('Backups')).toContain('The databases could not be read');
      expect(stat('Backups')).not.toContain('on time');
      expect(section('alerts-title')).toContain('The databases could not be read');
      expect(section('alerts-title')).not.toContain('Nothing needs attention.');
    });
  });

  it('says what this account may not see instead of showing it empty', async () => {
    routes[`GET ${O}/nodes`] = () => json({}, 404);
    routes[`GET ${O}/audit-events`] = () => json({}, 404);
    await open();
    expect(element().querySelector('.next-step')).toBeNull();
    expect(section('servers-title')).toContain('Visible to administrators');
    expect(section('activity-title')).toContain('Only admins see the audit log.');
    expect(section('recent-title')).toContain('storefront');
    expect(stat('Servers ready')).toContain('Visible to administrators');
  });

  it('still shows the rest when applications cannot be listed', async () => {
    routes[`GET ${E}/applications`] = () => json({}, 500);
    await open();
    expect(stat('Apps live')).toMatch(/0\s*\/\s*0/);
    expect(section('activity-title')).toContain('deployment.failed');
    expect(section('recent-title')).toContain('No deployment yet.');
    expect(section('alerts-title')).toContain('The apps could not be read');
    expect(section('alerts-title')).not.toContain('Nothing needs attention.');
  });

  it('never fetches for more applications than its bound', async () => {
    let requests = 0;
    routes[`GET ${E}/applications`] = () =>
      page(Array.from({ length: 100 }, (_item, index) => ({ id: `a${String(index)}`, name: 'x' })));
    const fetchRoutes = routes;
    for (let index = 0; index < 100; index++)
      fetchRoutes[`GET ${E}/applications/a${String(index)}/deployments`] = () => {
        requests++;
        return page([]);
      };
    await open();
    expect(requests).toBe(40);
  });
});

describe('landing after sign-in', () => {
  async function landing(answer: () => Response): Promise<string> {
    TestBed.configureTestingModule({
      providers: [
        provideRouter(
          appRoutes,
          withComponentInputBinding(),
          withRouterConfig({ paramsInheritanceStrategy: 'always' }),
        ),
        {
          provide: IDENTITY_FETCH,
          useValue: (request: Request) =>
            Promise.resolve(
              new URL(request.url).pathname === '/api/v1/organizations' ? answer() : page([]),
            ),
        },
      ],
    });
    const harness = await RouterTestingHarness.create('/home');
    for (let i = 0; i < 6; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return harness.routeDebugElement?.injector.get(RouterToken).url ?? '';
  }

  it('goes straight to the only organization', async () => {
    expect(await landing(() => page([{ id: ORG, name: 'Acme', slug: 'acme', ...stamp }]))).toBe(
      `/orgs/${ORG}`,
    );
  });
  it('lists several, or none', async () => {
    expect(
      await landing(() =>
        page([
          { id: 'a', name: 'A', slug: 'a' },
          { id: 'b', name: 'B', slug: 'b' },
        ]),
      ),
    ).toBe('/orgs');
  });
  it('asks to sign in when there is no session', async () => {
    expect(await landing(() => json({}, 401))).toBe('/auth/login');
  });
});
