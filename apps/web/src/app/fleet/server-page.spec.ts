import { TestBed } from '@angular/core/testing';
import { provideRouter, withComponentInputBinding, withRouterConfig } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { appRoutes } from '../app.routes';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { DEFAULT_VOLUME } from '../delivery/volume-view.spec-helpers';
import { I18n } from '../ui/i18n';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const BASE = `/api/v1/organizations/${ORG}`;
const node = {
  id: NODE,
  name: 'edge-1',
  status: 'ready',
  labels: { region: 'par' },
  facts: {
    hostname: 'edge-1.example.com',
    os: 'Ubuntu',
    os_version: '24.04',
    cpu_count: 4,
    memory_bytes: 8 * 2 ** 30,
    agent_version: '0.1.0-alpha.3',
  },
  publicAddresses: [] as string[],
  applicationDomain: null,
  leaseEpoch: 3,
  createdAt: '2026-11-06T09:00:00Z',
  lastHeartbeatAt: new Date(Date.now() - 3000).toISOString(),
};
const replica = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000dd',
  releaseId: '0190f5a8-7b1c-7e2d-8f3a-0000000000ee',
  replica: 0,
  container: 'sk-shop-web-0123456789ab-r1-0',
  cpuMillis: 250,
  memoryBytes: 256 * 2 ** 20,
  placedAt: '2026-11-21T09:00:00Z',
  application: { id: '0190f5a8-7b1c-7e2d-8f3a-0000000000a1', name: 'shop-web' },
  project: { id: '0190f5a8-7b1c-7e2d-8f3a-0000000000p1', name: 'Shop' },
  environment: { id: '0190f5a8-7b1c-7e2d-8f3a-0000000000e1', name: 'production' },
  state: 'running',
  stopReason: null,
  observedAt: '2026-11-22T09:59:30Z',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('server page (#264)', () => {
  let harness: RouterTestingHarness;
  let routes: Partial<Record<string, () => Response>>;

  beforeEach(async () => {
    routes = {
      [`GET ${BASE}/nodes`]: () => json({ items: [node], nextCursor: null }),
      [`GET ${BASE}/nodes/${NODE}`]: () => json(node),
      [`GET ${BASE}/nodes/${NODE}/replicas`]: () => json({ items: [replica], truncated: false }),
      [`GET ${BASE}/nodes/${NODE}/untracked-containers`]: () => json({ items: [] }),
      [`GET ${BASE}/nodes/${NODE}/metrics`]: () => json({ kept: false }),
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
            const handler = routes[`${request.method} ${new URL(request.url).pathname}`];
            return Promise.resolve(handler ? handler() : json({}, 404));
          },
        },
      ],
    });
    harness = await RouterTestingHarness.create();
  });
  // The language is kept in localStorage: put it back, or later files read French.
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
  });

  function element(): HTMLElement {
    const found = harness.routeNativeElement;
    if (!found) throw new Error('missing route');
    return found;
  }
  async function open(url: string): Promise<void> {
    await harness.navigateByUrl(url);
    for (let i = 0; i < 6; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
  }

  it('shows the server, its machine and what runs on it', async () => {
    await open(`/orgs/${ORG}/servers/${NODE}`);
    const text = element().textContent;
    expect(element().querySelector('h1')?.textContent).toContain('edge-1');
    expect(text).toContain('ready');
    expect(text).toContain('agent 0.1.0-alpha.3');
    expect(text).toContain('edge-1.example.com · Ubuntu 24.04');
    expect(text).toContain('8 GiB');
    expect(text).toContain('None declared');
    // What is not built yet has no button.
    const buttons = [...element().querySelectorAll('button')].map((one) => one.textContent.trim());
    expect(buttons).not.toContain('Terminal');
    expect(buttons).not.toContain('Drain');

    await open(`/orgs/${ORG}/servers/${NODE}?section=resources`);
    const row = [...element().querySelectorAll('a')].find((a) => a.textContent === 'shop-web');
    expect(row?.getAttribute('href')).toBe(
      `/orgs/${ORG}/projects/${replica.project.id}/environments/${replica.environment.id}/applications/${replica.application.id}`,
    );
    const table = element().textContent;
    expect(table).toContain('Shop · production');
    expect(table).toContain('0.25');
    expect(table).toContain('256 MiB');
    expect(table).toContain('running');
    expect(table).not.toContain('Only the first 200 replicas are counted.');
  });

  /** Opens the field of the name, and types into it. */
  async function typeName(value: string): Promise<HTMLInputElement> {
    element()
      .querySelector<HTMLButtonElement>('button[aria-label="Change the name of edge-1"]')
      ?.click();
    await harness.fixture.whenStable();
    const field = element().querySelector<HTMLInputElement>('#server-name');
    if (!field) throw new Error('no field for the name');
    expect(field.value).toBe('edge-1');
    expect(document.activeElement).toBe(field);
    field.value = value;
    field.dispatchEvent(new Event('input'));
    return field;
  }
  async function submitName(): Promise<void> {
    element()
      .querySelector('sk-server-name-row form')
      ?.dispatchEvent(new Event('submit', { cancelable: true }));
    for (let i = 0; i < 4; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  it('gives the server another name, in the place of the one it has', async () => {
    let sent = 0;
    routes[`POST ${BASE}/nodes/${NODE}/name`] = () => {
      sent++;
      return json({ ...node, name: 'prod-1' });
    };
    await open(`/orgs/${ORG}/servers/${NODE}`);
    await typeName('Prod 1');
    await submitName();
    expect(element().textContent).toContain('Name it with 3 to 40 lowercase letters');
    expect(sent).toBe(0);
    // The name it has already is nothing to save.
    element().querySelector<HTMLButtonElement>('sk-server-name-row button[type="button"]')?.click();
    await harness.fixture.whenStable();
    await typeName('edge-1');
    await submitName();
    expect(sent).toBe(0);
    await typeName(' prod-1 ');
    await submitName();
    expect(sent).toBe(1);
    expect(element().querySelector('h1')?.textContent).toBe('prod-1');
    expect(element().querySelector('#server-name')).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Change the name of prod-1');
  });

  it('says why a name is refused, and takes another one', async () => {
    let answer = () => json({ code: 'node_name_taken', status: 409 }, 409);
    routes[`POST ${BASE}/nodes/${NODE}/name`] = () => answer();
    await open(`/orgs/${ORG}/servers/${NODE}`);
    const field = await typeName('web-1');
    await submitName();
    expect(element().querySelector('#server-name-error')?.textContent.trim()).toBe(
      'Another server has this name.',
    );
    expect(field.getAttribute('aria-invalid')).toBe('true');
    answer = () => json({ ...node, name: 'web-2' });
    field.value = 'web-2';
    field.dispatchEvent(new Event('input'));
    await submitName();
    expect(element().querySelector('h1')?.textContent).toBe('web-2');
  });

  it('keeps the name of a server that was removed', async () => {
    routes[`GET ${BASE}/nodes/${NODE}`] = () => json({ ...node, status: 'removed' });
    await open(`/orgs/${ORG}/servers/${NODE}`);
    expect(element().querySelector('sk-server-name-row')?.textContent).toContain('edge-1');
    expect(element().querySelector('sk-server-name-row button')).toBeNull();
  });

  it('sets its public addresses from its own page, not only from the list', async () => {
    routes[`POST ${BASE}/nodes/${NODE}/public-addresses`] = () =>
      json({ ...node, publicAddresses: ['203.0.113.10'] });
    await open(`/orgs/${ORG}/servers/${NODE}`);
    const set = [...element().querySelectorAll('button')].find(
      (one) => one.textContent.trim() === 'Set',
    );
    expect(set?.getAttribute('aria-label')).toBe('Edit the public addresses of edge-1');
    set?.click();
    await harness.fixture.whenStable();
    harness.fixture.detectChanges();
    const field = element().querySelector<HTMLTextAreaElement>('#public-addresses');
    expect(field).not.toBeNull();
    if (!field) return;
    field.value = '203.0.113.10';
    field.dispatchEvent(new Event('input'));
    field.closest('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
    for (let i = 0; i < 6; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
    expect(element().querySelector('#public-addresses')).toBeNull();
    expect(element().textContent).toContain('203.0.113.10');
    expect(element().textContent).not.toContain('None declared');
  });

  it('sets the domain of its applications, one form at a time (ADR 0039)', async () => {
    const domain = `${BASE}/nodes/${NODE}/application-domain`;
    const addressed = { ...node, publicAddresses: ['8.8.8.8'] };
    routes[`GET ${BASE}/nodes/${NODE}`] = () => json(addressed);
    routes[`POST ${domain}/check`] = () =>
      json({
        hostname: 'check.apps.example.com',
        status: 'public',
        match: 'serving',
        addresses: ['8.8.8.8'],
      });
    routes[`POST ${domain}`] = () => json({ ...addressed, applicationDomain: 'apps.example.com' });
    await open(`/orgs/${ORG}/servers/${NODE}`);
    expect(element().textContent).toContain('None: they get a test address in plain HTTP');
    const edit = async (label: string) => {
      element().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)?.click();
      await harness.fixture.whenStable();
      harness.fixture.detectChanges();
    };
    await edit('Edit the public addresses of edge-1');
    expect(element().querySelector('#public-addresses')).not.toBeNull();
    await edit('Edit the domain for the applications of edge-1');
    expect(element().querySelector('#public-addresses')).toBeNull();
    const field = element().querySelector<HTMLInputElement>('#application-domain');
    if (!field) throw new Error('no field');
    field.value = 'apps.example.com';
    field.dispatchEvent(new Event('input'));
    field.closest('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
    for (let i = 0; i < 6; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
    expect(element().querySelector('#application-domain')).toBeNull();
    expect(element().textContent).toContain('*.apps.example.com');
  });

  it('lists its volumes with what each holds, and says what closes it (ADR 0038)', async () => {
    const { application, project, environment } = replica;
    const volume = {
      ...DEFAULT_VOLUME,
      nodeId: NODE,
      application,
      database: null,
      project,
      environment,
    };
    const items = [
      { ...volume, id: 'v1', usedBytes: 6 * 2 ** 30, usage: 'over' },
      { ...volume, id: 'v2', name: 'cache', usedBytes: null, measuredAt: null, usage: null },
      { ...volume, id: 'v3', name: 'old', application: null, detachedAt: '2026-12-18T10:00:00Z' },
      // A database's: never called deleted.
      {
        ...volume,
        id: 'v5',
        name: 'data',
        application: null,
        database: { id: 'd1', name: 'orders' },
      },
      // Its application is there, and its page does not list a detached volume.
      { ...volume, id: 'v4', name: 'unused', detachedAt: '2026-12-18T10:00:00Z' },
    ];
    routes[`GET ${BASE}/volumes`] = () => json({ items, truncated: false });
    await open(`/orgs/${ORG}/servers/${NODE}?section=resources`);
    expect(element().querySelector('.note-warn')?.textContent).toContain(
      'shop-web · uploads has grown past its size.',
    );
    const section = element().querySelector('[aria-labelledby="server-volumes-title"]');
    const text = section?.textContent.replace(/\s+/g, ' ') ?? '';
    expect(text).toContain('6 GiB of 5 GiB');
    expect(text).toContain('5 GiB, not measured yet');
    expect(text).toMatch(/data\s*3.4 GiB of 5 GiB\s*orders/);
    expect(text).toMatch(/old\s*detached\s*3.4 GiB of 5 GiB\s*nothing any more/);
    const links = [...(section?.querySelectorAll('a') ?? [])];
    expect(links.map((a) => a.textContent)).toEqual(['uploads', 'cache', 'old', 'data', 'unused']);
    expect(links[3]?.getAttribute('href')).toBe(
      `/orgs/${ORG}/projects/${project.id}/environments/${environment.id}/databases/d1?section=storage`,
    );
    // Nothing uses them: they are deleted from the page of their environment.
    for (const link of [links[2], links[4]])
      expect(link.getAttribute('href')).toBe(
        `/orgs/${ORG}/projects/${project.id}/environments/${environment.id}`,
      );
    expect(links[0]?.getAttribute('href')).toBe(
      `/orgs/${ORG}/projects/${project.id}/environments/${environment.id}/applications/${application.id}?tab=config&section=storage`,
    );
  });

  it('still shows the server when its volumes cannot be read, or when it has none', async () => {
    await open(`/orgs/${ORG}/servers/${NODE}?section=resources`);
    expect(element().textContent).toContain('shop-web');
    expect(element().querySelector('#server-volumes-title')).toBeNull();
    expect(element().querySelector('.note-warn')).toBeNull();
  });

  it('speaks French, names stay as typed', async () => {
    TestBed.inject(I18n).use('fr');
    routes[`GET ${BASE}/nodes/${NODE}/replicas`] = () => json({ items: [], truncated: true });
    await open(`/orgs/${ORG}/servers/${NODE}?section=agent`);
    const text = element().textContent;
    expect(text).toContain('edge-1');
    expect(text).toContain('Époque');
    expect(text).toMatch(/il y a \d+ s/);
    await open(`/orgs/${ORG}/servers/${NODE}`);
    expect(element().textContent).toContain('8 Gio');
    await open(`/orgs/${ORG}/servers/${NODE}?section=resources`);
    expect(element().textContent).toContain('Aucune réplique ne tourne sur ce serveur.');
    expect(element().textContent).toContain('Seules les 200 premières répliques sont comptées.');
    // A quarter of a core, with the French decimal comma.
    routes[`GET ${BASE}/nodes/${NODE}/replicas`] = () =>
      json({ items: [replica], truncated: false });
    await open(`/orgs/${ORG}/servers`);
    await open(`/orgs/${ORG}/servers/${NODE}?section=resources`);
    expect(element().textContent).toContain('0,25');
    expect(element().textContent).toContain('256 Mio');
    expect(element().textContent).not.toContain('0.25');
  });

  it('lists an application once, however many replicas it has', async () => {
    routes[`GET ${BASE}/nodes/${NODE}/replicas`] = () =>
      json({
        items: [replica, { ...replica, id: 'second', replica: 1, state: 'exited' }],
        truncated: false,
      });
    await open(`/orgs/${ORG}/servers/${NODE}?section=resources`);
    const names = [...element().querySelectorAll('a')].filter((a) => a.textContent === 'shop-web');
    expect(names).toHaveLength(1);
    expect(element().textContent).toContain('1 of 2 replicas running');
    expect(element().textContent).toContain('exited');
    expect(element().textContent).toContain('512 MiB');
  });

  it('offers to remove a server only while it is there to remove', async () => {
    const remove = () =>
      element().querySelector<HTMLButtonElement>('button[aria-label="Remove edge-1"]');
    await open(`/orgs/${ORG}/servers/${NODE}?section=danger`);
    expect(remove()?.disabled).toBe(false);
    expect(element().textContent).toContain('Its certificates are revoked');

    // Reached from an old link: the API answers 404 to a second removal.
    routes[`GET ${BASE}/nodes/${NODE}`] = () => json({ ...node, status: 'removed' });
    await open(`/orgs/${ORG}/servers`);
    await open(`/orgs/${ORG}/servers/${NODE}?section=danger`);
    expect(remove()?.disabled).toBe(true);
    expect(element().textContent).toContain('It was removed already.');
  });

  it('says when the server is not there', async () => {
    routes[`GET ${BASE}/nodes/${NODE}`] = () => json({ status: 404 }, 404);
    await open(`/orgs/${ORG}/servers/${NODE}`);
    expect(element().querySelector('h1')?.textContent).toContain('Server not found');
    expect(element().textContent).not.toContain('edge-1');
  });

  it('opens from the server list', async () => {
    await open(`/orgs/${ORG}/servers`);
    const link = [...element().querySelectorAll('a')].find((a) => a.textContent === 'edge-1');
    expect(link?.getAttribute('href')).toBe(`/orgs/${ORG}/servers/${NODE}`);
  });
});
