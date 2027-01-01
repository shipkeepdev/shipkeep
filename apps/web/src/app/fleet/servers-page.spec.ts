import { TestBed } from '@angular/core/testing';
import {
  provideRouter,
  Router,
  withComponentInputBinding,
  withRouterConfig,
} from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { InstallCommand, installCommand } from './install-command';
import { ORDER } from './server-orders.spec-helpers';

import { appRoutes } from '../app.routes';
import { BACKUP, DATABASE } from '../data/database-view.spec-helpers';
import { VOLUME_BACKUP } from '../data/volume-backup-view.spec-helpers';
import { DEFAULT_VOLUME } from '../delivery/volume-view.spec-helpers';
import { IDENTITY_FETCH } from '../identity/identity-api';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const BASE = `/api/v1/organizations/${ORG}`;
const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const TOKEN = 'J'.repeat(43);
const node = {
  id: NODE,
  name: 'edge-1',
  status: 'ready',
  labels: {},
  facts: { cpu_count: 4, memory_bytes: 8 * 2 ** 30 },
  publicAddresses: [] as string[],
  applicationDomain: null,
  leaseEpoch: 1,
  createdAt: '2026-11-06T09:00:00Z',
  lastHeartbeatAt: '2026-11-06T09:00:00Z',
};
const other = { ...node, id: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc', name: 'edge-2' };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Metrics of a server whose values all scale with n, so that each chart names its server. */
const metrics = (n: number) => {
  const t0 = 1_795_000_000;
  const series = (v: number) => [
    { labels: {}, points: [0, 1, 2].map((i) => ({ t: t0 + i * 30, v })) },
  ];
  return json({
    kept: true,
    range: '1h',
    stepSeconds: 30,
    from: new Date(t0 * 1000).toISOString(),
    to: new Date((t0 + 60) * 1000).toISOString(),
    cpu: series(0.5 * n),
    memory: series(n * 2 ** 30),
    memoryTotal: series(8 * 2 ** 30),
    disk: series(10 * n * 2 ** 30),
    diskTotal: series(50 * 2 ** 30),
    received: series(1536 * n),
    sent: series(512),
  });
};

describe('the servers: their list, adding one, and the page of each', () => {
  let harness: RouterTestingHarness;
  let requests: { method: string; path: string; body: unknown }[];
  let nodes: unknown[];
  let upgrades: unknown;
  let routes: Partial<Record<string, () => Response | Promise<Response>>>;
  let volumes: () => Response;
  let removal: () => Response;

  beforeEach(async () => {
    requests = [];
    nodes = [node, other];
    upgrades = { version: '0.2.0', pending: [], rollout: null };
    volumes = () => json({ items: [], truncated: false });
    removal = () => {
      nodes = [];
      return new Response(null, { status: 204 });
    };
    routes = {
      [`GET ${BASE}/nodes`]: () => json({ items: nodes, nextCursor: null }),
      [`GET ${BASE}/nodes/${NODE}`]: () => json(nodes[0] ?? {}, nodes.length ? 200 : 404),
      [`GET ${BASE}/nodes/${other.id}`]: () => json(other),
      [`GET ${BASE}/nodes/${NODE}/replicas`]: () => json({ items: [], truncated: false }),
      [`GET ${BASE}/nodes/${other.id}/replicas`]: () => json({ items: [], truncated: false }),
      [`GET ${BASE}/agent-upgrades`]: () => json(upgrades),
      [`GET ${BASE}/node-readoptions`]: () => json({ items: [] }),
      [`GET ${BASE}/server-orders`]: () => json({ items: [] }),
      [`POST ${BASE}/agent-upgrades`]: () => {
        const rollout = {
          id: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
          version: '0.2.0',
          state: 'running',
          nodeIds: [NODE, other.id],
          position: 0,
          failure: null,
          createdAt: '2026-11-06T09:00:00Z',
          updatedAt: '2026-11-06T09:00:00Z',
          completedAt: null,
        };
        upgrades = { version: '0.2.0', pending: [NODE, other.id], rollout };
        return json(rollout, 202);
      },
      [`POST ${BASE}/join-tokens`]: () =>
        json(
          {
            id: 't1',
            token: TOKEN,
            expiresAt: '2026-11-06T09:15:00Z',
            caFingerprint: FINGERPRINT,
            gatewayAddress: 'shipkeep.example.com:7443',
          },
          201,
        ),
      [`POST ${BASE}/confirmations`]: () =>
        json({ id: 'c1', token: 'confirmation-fixture', expiresAt: '2026-11-06T09:05:00Z' }, 201),
      [`POST ${BASE}/nodes/${NODE}/public-addresses`]: () => {
        const sent = (requests.at(-1)?.body as { publicAddresses: string[] }).publicAddresses;
        if (sent.includes('10.0.0.5'))
          return json(
            {
              status: 400,
              code: 'node_public_address_not_public',
              details: { index: sent.indexOf('10.0.0.5') },
            },
            400,
          );
        nodes = [{ ...node, publicAddresses: sent }];
        return json(nodes[0]);
      },
      [`GET ${BASE}/nodes/${NODE}/metrics`]: () => metrics(1),
      [`GET ${BASE}/nodes/${other.id}/metrics`]: () => metrics(2),
      [`GET ${BASE}/volumes`]: () => volumes(),
      [`POST ${BASE}/nodes/${NODE}/remove`]: () => removal(),
    };
    copied = [];
    TestBed.configureTestingModule({
      providers: [
        {
          provide: PRIVATE_CLIPBOARD,
          useValue: (value: string) => {
            copied.push(value);
            return Promise.resolve();
          },
        },
        provideRouter(
          appRoutes,
          withComponentInputBinding(),
          withRouterConfig({ paramsInheritanceStrategy: 'always' }),
        ),
        {
          provide: InstallCommand,
          useValue: {
            load: () =>
              Promise.resolve((token: { gatewayAddress: string; caFingerprint: string }) =>
                installCommand(
                  'https://shipkeep.example.com',
                  { installer: 'b'.repeat(64), amd64: 'c'.repeat(64), arm64: 'd'.repeat(64) },
                  token,
                ),
              ),
            // Without the command of a pairing, the page offers a token at once.
            pairing: () => Promise.reject(new Error('no manifest')),
          },
        },
        {
          provide: IDENTITY_FETCH,
          useValue: async (request: Request) => {
            const path = new URL(request.url).pathname;
            const text = request.method === 'GET' ? '' : await request.clone().text();
            requests.push({
              method: request.method,
              path,
              body: text ? (JSON.parse(text) as unknown) : undefined,
            });
            const handler = routes[`${request.method} ${path}`];
            return handler ? handler() : json({}, 404);
          },
        },
      ],
    });
    harness = await RouterTestingHarness.create();
    await harness.navigateByUrl(`/orgs/${ORG}/servers`);
    await settle();
  });

  let copied: string[] = [];
  function element(): HTMLElement {
    const element = harness.routeNativeElement;
    if (!element) throw new Error('missing route');
    return element;
  }
  async function settle(): Promise<void> {
    for (let i = 0; i < 6; i++) {
      await harness.fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    harness.fixture.detectChanges();
  }
  function fill(id: string, value: string): void {
    const input = element().querySelector<HTMLInputElement>(`#${id}`);
    if (!input) throw new Error(`missing ${id}`);
    input.value = value;
    input.dispatchEvent(new Event('input'));
    harness.fixture.detectChanges();
  }
  async function submit(selector: string): Promise<void> {
    element()
      .querySelector(selector)
      ?.closest('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
  }

  async function open(path: string, organization = ORG): Promise<void> {
    await harness.navigateByUrl(`/orgs/${organization}/servers${path}`);
    await settle();
  }
  const nodeReads = () =>
    requests.filter(({ method, path }) => method === 'GET' && path === `${BASE}/nodes`).length;
  /** Shows the list again with its timers under the test's control. */
  async function reopenWithFakeTimers(): Promise<void> {
    await open('/new');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await open('');
  }
  const url = () => TestBed.inject(Router).url;
  const button = (label: string) =>
    [...element().querySelectorAll('button')].find((one) => one.textContent.trim() === label);
  // Without the command of a pairing, the page offers a token at once.
  const addWithToken = () => open('/new');

  it('lists servers with their status and capacity', () => {
    const table =
      element().querySelector('[role="region"][aria-label="Servers"]')?.textContent ?? '';
    expect(table).toContain('edge-1');
    expect(table).toContain('ready');
    expect(table).toContain('4\u00a0CPU · 8\u00a0GiB');
  });

  it('reads the list again every 30 seconds, so a status changes on its own', async () => {
    try {
      await reopenWithFakeTimers();
      const reads = nodeReads();
      nodes = [{ ...node, status: 'suspect' }, other];
      await vi.advanceTimersByTimeAsync(29_000);
      expect(nodeReads()).toBe(reads);
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(nodeReads()).toBe(reads + 1);
      const table =
        element().querySelector('[role="region"][aria-label="Servers"]')?.textContent ?? '';
      expect(table).toContain('suspect');
      expect(table).not.toContain('Loading');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the list on screen when a timed read fails', async () => {
    try {
      await reopenWithFakeTimers();
      routes[`GET ${BASE}/nodes`] = () => json({}, 500);
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      const table =
        element().querySelector('[role="region"][aria-label="Servers"]')?.textContent ?? '';
      expect(table).toContain('edge-1');
      expect(table).toContain('ready');
      expect(table).not.toContain('Loading');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the orders shown when a timed orders read fails', async () => {
    try {
      const order = { ...ORDER, pairingId: null };
      routes[`GET ${BASE}/server-orders`] = () => json({ items: [order] });
      await reopenWithFakeTimers();
      const orders = () =>
        element().querySelector('section[aria-labelledby="open-orders-title"]')?.textContent ?? '';
      expect(orders()).toContain('web-1');
      routes[`GET ${BASE}/server-orders`] = () => json({}, 500);
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      expect(orders()).toContain('web-1');
      expect(element().querySelector('a[aria-label="Follow web-1"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the error of a failed first read while timed reads keep failing', async () => {
    try {
      await open('/new');
      routes[`GET ${BASE}/nodes`] = () => json({}, 500);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      await open('');
      const alert = () =>
        element().querySelector('[role="region"][aria-label="Servers"] [role="alert"]')
          ?.textContent ?? '';
      const shown = alert();
      expect(shown).not.toBe('');
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      expect(alert()).toBe(shown);
      expect(element().textContent).not.toContain('Loading…');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops reading the list once the page is left', async () => {
    try {
      await reopenWithFakeTimers();
      await open('/new');
      const reads = nodeReads();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(nodeReads()).toBe(reads);
    } finally {
      vi.useRealTimers();
    }
  });

  it('only lists them: what is done to one, and its charts, are on its page', () => {
    const page = element().querySelector('sk-servers-page');
    expect(page?.querySelectorAll('button')).toHaveLength(0);
    expect(page?.querySelector('sk-metric-chart')).toBeNull();
    expect(
      [...(page?.querySelectorAll('a') ?? [])].map((link) => link.getAttribute('href')),
    ).toEqual(['new', NODE, other.id].map((path) => `/orgs/${ORG}/servers/${path}`));
  });

  it('adds a server on a page that shows no other one', async () => {
    await open('/new');
    const page = element().querySelector('sk-server-add-page');
    expect(page?.querySelector('h1')?.textContent).toBe('Add a server');
    expect(page?.textContent).not.toContain('edge-1');
    expect(requests.some(({ path }) => path.endsWith('/metrics'))).toBe(false);
  });

  it('upgrades the agents on an older release, naming the servers in turn (ADR 0028)', async () => {
    // Every agent is on the control plane's version: the page says nothing about upgrades.
    expect(element().querySelector('#agent-upgrades-title')).toBeNull();
    upgrades = { version: '0.2.0', pending: [NODE, other.id], rollout: null };
    // Shown again, through another organization: the card reads the new state.
    await harness.navigateByUrl('/orgs/0190f5a8-7b1c-7e2d-8f3a-0000000000dd/servers');
    await settle();
    await harness.navigateByUrl(`/orgs/${ORG}/servers`);
    await settle();
    const card = () => element().querySelector('section[aria-labelledby="agent-upgrades-title"]');
    expect(card()?.textContent).toContain(
      '2 servers run an older agent than the control plane, 0.2.0.',
    );
    const start = [...(card()?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent.trim() === 'Upgrade agents',
    );
    start?.click();
    await settle();
    expect(requests.find((r) => r.method === 'POST')).toEqual({
      method: 'POST',
      path: `${BASE}/agent-upgrades`,
      body: { version: '0.2.0' },
    });
    expect(card()?.textContent).toContain('Upgrading agents to 0.2.0: server 1 of 2, edge-1.');
  });

  it('issues a join token after re-authentication and shows a verified install command', async () => {
    await addWithToken();
    fill('join-password', 'correct horse browser fixture');
    await submit('#join-password');
    expect(requests.find((r) => r.method === 'POST')).toEqual({
      method: 'POST',
      path: `${BASE}/join-tokens`,
      body: { password: 'correct horse browser fixture' },
    });
    expect(element().querySelector<HTMLInputElement>('#join-token')?.value).toBe(TOKEN);
    const config = element().querySelector('pre[aria-label="Install command"]')?.textContent ?? '';
    expect(config).toContain("--control-plane 'shipkeep.example.com:7443'");
    expect(config).toContain(`--ca-fingerprint '${FINGERPRINT}'`);
    // The token stays out of the configuration and of command lines.
    expect(config).not.toContain(TOKEN);
    expect(element().textContent).not.toContain('correct horse');
    // The command is long and scrolls sideways: one button copies all of it, and only it.
    const copy = [...element().querySelectorAll('button')].find(
      (button) => button.textContent.trim() === 'Copy the command',
    );
    copy?.click();
    await settle();
    expect(copied).toEqual([config]);
    // The confirmation names the command and sits next to its button, not under the token.
    const statuses = [
      ...element().querySelectorAll('section[aria-labelledby="add-title"] [role="status"]'),
    ].map((status) => status.textContent.trim());
    expect(statuses).toEqual(['Command copied.']);
  });

  it('forgets the token and its command when another organization is shown', async () => {
    await addWithToken();
    fill('join-password', 'correct horse browser fixture');
    await submit('#join-password');
    expect(element().querySelector('#join-token')).not.toBeNull();
    // Same page instance, another organization: the command would enroll into the first one.
    await open('/new', '0190f5a8-7b1c-7e2d-8f3a-0000000000dd');
    expect(element().querySelector('#join-token')).toBeNull();
    expect(element().querySelector('pre[aria-label="Install command"]')).toBeNull();
    expect(element().textContent).not.toContain(TOKEN);
  });

  it('drops the copy confirmation of the previous token when a new one is issued', async () => {
    await addWithToken();
    fill('join-password', 'correct horse browser fixture');
    await submit('#join-password');
    const copyToken = () =>
      [...element().querySelectorAll('button')].find(
        (button) => button.textContent.trim() === 'Copy',
      );
    copyToken()?.click();
    await settle();
    const statuses = () =>
      [...element().querySelectorAll('section[aria-labelledby="add-title"] [role="status"]')].map(
        (status) => status.textContent.trim(),
      );
    expect(statuses()).toEqual(['Copied. Save it in a secure place.']);
    // Done, then a second token: the clipboard still holds the first one.
    [...element().querySelectorAll('button')]
      .find((button) => button.textContent.trim() === 'Done')
      ?.click();
    await settle();
    await addWithToken();
    fill('join-password', 'correct horse browser fixture');
    await submit('#join-password');
    expect(element().querySelector('#join-token')).not.toBeNull();
    expect(statuses()).toEqual([]);
  });

  it('keeps the issued token when the command cannot carry the gateway address', async () => {
    // The manifest loads, but building the command throws: the token already exists and is shown
    // once, so the page must fall back to the manual setup instead of failing the whole request.
    vi.spyOn(TestBed.inject(InstallCommand), 'load').mockResolvedValue(() => {
      throw new Error('Verified installer requires HTTPS and valid build artifacts.');
    });
    await addWithToken();
    fill('join-password', 'correct horse browser fixture');
    await submit('#join-password');
    expect(element().querySelector<HTMLInputElement>('#join-token')?.value).toBe(TOKEN);
    expect(element().querySelector('pre[aria-label="Install command"]')).toBeNull();
    expect(element().querySelector('pre[aria-label="agent.yaml"]')?.textContent).toContain(
      'address: shipkeep.example.com:7443',
    );
    // The request is not reported as failed. The only alert left is the shell's, about the
    // organization this fixture does not stub.
    const alerts = [...element().querySelectorAll('[role="alert"]')].map((alert) =>
      alert.textContent.trim(),
    );
    expect(alerts.filter((text) => !text.startsWith('This organization is not available'))).toEqual(
      [],
    );
  });

  it('falls back to the manual setup when the installer is unavailable, without the token', async () => {
    vi.spyOn(TestBed.inject(InstallCommand), 'load').mockRejectedValue(new Error('no manifest'));
    await addWithToken();
    fill('join-password', 'correct horse browser fixture');
    await submit('#join-password');
    expect(element().querySelector<HTMLInputElement>('#join-token')?.value).toBe(TOKEN);
    expect(element().querySelector('pre[aria-label="Install command"]')).toBeNull();
    const config = element().querySelector('pre[aria-label="agent.yaml"]')?.textContent ?? '';
    expect(config).toContain('address: shipkeep.example.com:7443');
    expect(config).toContain(`ca_fingerprint: ${FINGERPRINT}`);
    expect(config).not.toContain(TOKEN);
  });

  it('offers no removal of the server that runs the control plane, whose agent upgrades it', async () => {
    nodes = [{ ...node, facts: { ...node.facts, role: 'control-plane-only' } }, other];
    await open(`/${NODE}?section=danger`);
    expect(button('Remove')?.disabled).toBe(true);
    expect(element().textContent).toContain('It runs the control plane, which its agent upgrades');
    await open(`/${other.id}?section=danger`);
    expect(button('Remove')?.disabled).toBe(false);
    // Silent past its lease, as a machine lost and restored elsewhere: it can go.
    nodes = [{ ...node, status: 'down', facts: { ...node.facts, role: 'control-plane-only' } }];
    await open(`/${NODE}?section=danger`);
    expect(button('Remove')?.disabled).toBe(false);
  });

  it('removes a server only after its exact name is typed, with a confirmation token', async () => {
    await open(`/${NODE}?section=danger`);
    button('Remove')?.click();
    await settle();
    const confirm = () =>
      Array.from(element().querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent.includes('Remove the server'),
      );
    fill('confirm-name', 'edge');
    expect(confirm()?.disabled).toBe(true);
    fill('confirm-name', 'edge-1');
    expect(confirm()?.disabled).toBe(false);
    const frame = vi.spyOn(TestBed.inject(ShellContext), 'refresh');
    await submit('#confirm-name');
    // The frame counts the connected agents too.
    expect(frame).toHaveBeenCalled();
    expect(requests.filter((r) => r.method === 'POST')).toEqual([
      {
        method: 'POST',
        path: `${BASE}/confirmations`,
        body: { action: 'node.remove', target: NODE, name: 'edge-1' },
      },
      {
        method: 'POST',
        path: `${BASE}/nodes/${NODE}/remove`,
        body: { confirmation: 'confirmation-fixture', volumes: [] },
      },
    ]);
    expect(url()).toBe(`/orgs/${ORG}/servers`);
    expect(element().textContent).toContain('No server yet.');
  });

  describe('removing a server that stores volumes (ADR 0038, section 8)', () => {
    const volume = {
      ...DEFAULT_VOLUME,
      id: 'v1',
      nodeId: NODE,
      application: { id: 'a1', name: 'shop-web' },
      database: null,
      project: { id: 'p1', name: 'Lumen' },
      environment: { id: 'e1', name: 'production' },
      backup: { lastSucceededAt: null, underway: false, level: 'never', schedule: null },
      restore: null,
    };
    const VOLUME_BACKUPS = `GET ${BASE}/projects/p1/environments/e1/volumes/v1/backups`;
    const data = {
      ...volume,
      backup: null,
      id: 'v2',
      name: 'data',
      application: null,
      database: { id: 'd1', name: 'pg-orders' },
    };
    const DATABASE_ROUTE = `GET ${BASE}/projects/p1/environments/e1/databases/d1`;
    const dialog = () => element().querySelector('[role="alertdialog"]');
    const words = () => (dialog()?.textContent ?? '').replace(/\s+/g, ' ');
    const action = () => dialog()?.querySelector<HTMLButtonElement>('button[type="submit"]');
    const sent = () => requests.filter((r) => r.path === `${BASE}/nodes/${NODE}/remove`);
    // The language is kept in localStorage: put it back, or later tests read French.
    afterEach(() => {
      localStorage.removeItem('shipkeep-lang');
    });
    const ask = async (id = NODE) => {
      await open(`/${id}?section=danger`);
      element().querySelector<HTMLButtonElement>('sk-server-danger .btn-danger')?.click();
      await settle();
    };

    it('lists what stays on its disk, and names each volume in the request', async () => {
      volumes = () => json({ items: [volume, data], truncated: false });
      routes[DATABASE_ROUTE] = () =>
        json({
          ...DATABASE,
          backup: { ...DATABASE.backup, lastSucceededAt: new Date(Date.now() - 3 * 3_600_000) },
        });
      routes[`${DATABASE_ROUTE}/backups`] = () =>
        json({
          items: [BACKUP, { ...BACKUP, id: 'b2' }, { ...BACKUP, id: 'b3', state: 'failed' }],
        });
      await ask();
      expect(words()).toContain('stay on its disk, out of reach of Shipkeep');
      expect(
        [...(dialog()?.querySelectorAll('li') ?? [])].map((item) =>
          [...item.children].map((line) => line.textContent.replace(/\s+/g, ' ').trim()),
        ),
      ).toEqual([
        [
          'shop-web · uploads · 3.4 GiB of 5 GiB',
          'Lumen · production',
          'It is not backed up: its data is lost with the server.',
        ],
        [
          'pg-orders · data · 3.4 GiB of 5 GiB',
          'Lumen · production',
          'Last good backup: 3 h ago.',
          '2 good backups stay in the bucket atelier-nord-backups.',
        ],
      ]);
      fill('confirm-name', 'edge-1');
      await submit('#confirm-name');
      expect(sent().map((r) => r.body)).toEqual([
        { confirmation: 'confirmation-fixture', volumes: ['v1', 'v2'] },
      ]);
      expect(dialog()).toBeNull();
    });

    it('says of a volume what it says of a database: the age, and how many stay', async () => {
      const at = new Date(Date.now() - 26 * 3_600_000).toISOString();
      volumes = () =>
        json({
          items: [{ ...volume, backup: { ...volume.backup, lastSucceededAt: at } }],
          truncated: false,
        });
      const lines = () =>
        [...(dialog()?.querySelectorAll('li > span') ?? [])]
          .slice(2)
          .map((line) => [line.textContent.trim(), line.classList.contains('text-amber')]);
      routes[VOLUME_BACKUPS] = () =>
        json({ items: [VOLUME_BACKUP, { ...VOLUME_BACKUP, id: 'b2' }] });
      await ask();
      expect(lines()).toEqual([
        ['Last good backup: 26 h ago.', false],
        ['2 good backups stay in the bucket atelier-nord-backups.', false],
      ]);
      [...(dialog()?.querySelectorAll('button') ?? [])].at(-1)?.click();
      await settle();
      // Their number is a detail: the age is known without it.
      routes[VOLUME_BACKUPS] = () => json({}, 503);
      await ask();
      expect(lines()).toEqual([['Last good backup: 26 h ago.', false]]);
    });

    it('says in amber that a database has no backup, or that nobody knows', async () => {
      volumes = () => json({ items: [data], truncated: false });
      routes[DATABASE_ROUTE] = () => json(DATABASE);
      routes[`${DATABASE_ROUTE}/backups`] = () => json({ items: [] });
      await ask();
      const warned = () => dialog()?.querySelector('li .text-amber')?.textContent;
      expect(warned()).toContain('It is not backed up: its data is lost with the server.');
      [...(dialog()?.querySelectorAll('button') ?? [])].at(-1)?.click();
      await settle();
      routes[DATABASE_ROUTE] = () => json({}, 503);
      await ask();
      expect(warned()).toContain('Its backups could not be read.');
      // The data stays on the disk either way: the server can still be removed.
      fill('confirm-name', 'edge-1');
      expect(action()?.disabled).toBe(false);
    });

    it('shows the list again when it changed, and asks for the name again', async () => {
      volumes = () => json({ items: [volume], truncated: false });
      await ask();
      volumes = () => json({ items: [volume, data], truncated: false });
      const gone = removal;
      removal = () => json({ status: 409, code: 'node_holds_volumes', detail: 'secret' }, 409);
      fill('confirm-name', 'edge-1');
      await submit('#confirm-name');
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain(
        'The volumes it stores have changed',
      );
      expect(words()).toContain('pg-orders · data');
      expect(element().textContent).not.toContain('secret');
      expect(action()?.disabled).toBe(true);
      removal = gone;
      fill('confirm-name', 'edge-1');
      await submit('#confirm-name');
      expect(sent().at(-1)?.body).toEqual({
        confirmation: 'confirmation-fixture',
        volumes: ['v1', 'v2'],
      });
      expect(dialog()).toBeNull();
    });

    it('removes nothing while the list is unknown, then reads it again', async () => {
      volumes = () => json({}, 503);
      await ask();
      fill('confirm-name', 'edge-1');
      expect(words()).toContain('could not be read');
      expect(action()?.disabled).toBe(true);
      await submit('#confirm-name');
      expect(sent()).toEqual([]);
      volumes = () => json({ items: [], truncated: false });
      [...(dialog()?.querySelectorAll('button') ?? [])]
        .find((button) => button.textContent.trim() === 'Try again')
        ?.click();
      await settle();
      expect(words()).not.toContain('could not be read');
      expect(action()?.disabled).toBe(false);
    });

    it('cannot name more volumes than the list holds, and says so', async () => {
      TestBed.inject(I18n).use('fr');
      await settle();
      volumes = () => json({ items: [volume], truncated: true });
      await ask();
      fill('confirm-name', 'edge-1');
      expect(words()).toContain("plus de volumes qu'il n'est possible");
      expect(action()?.disabled).toBe(true);
    });

    it('starts over on another server, after a refusal of the first', async () => {
      removal = () => json({ status: 409, code: 'conflict' }, 409);
      await ask();
      fill('confirm-name', 'edge-1');
      await submit('#confirm-name');
      expect(element().querySelector('sk-server-danger > .alert')).not.toBeNull();
      await open(`/${other.id}?section=danger`);
      expect(dialog()).toBeNull();
      expect(element().querySelector('sk-server-danger > .alert')).toBeNull();
      await ask(other.id);
      expect(words()).toContain('edge-2');
      fill('confirm-name', 'edge-2');
      await submit('#confirm-name');
      expect(requests.at(-1)?.path).toBe(`${BASE}/nodes/${other.id}/remove`);
    });

    describe('that was ordered at Hetzner', () => {
      const DELETE = `${BASE}/server-orders/${ORDER.id}/delete-server`;
      const box = () => dialog()?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      const posts = () => requests.filter(({ method }) => method === 'POST');
      let order = ORDER;

      beforeEach(() => {
        order = { ...ORDER, name: 'edge-1', nodeId: NODE };
        routes[`GET ${BASE}/server-orders`] = () => json({ items: [order] });
        routes[`POST ${DELETE}`] = () => {
          order = { ...order, deletion: 'done' };
          return json(order);
        };
      });

      it('leaves it there, and billed, unless its owner asks', async () => {
        await ask();
        expect(words()).toContain('goes on costing you €8.99 a month');
        expect(box()?.checked).toBe(false);
        fill('confirm-name', 'edge-1');
        await submit('#confirm-name');
        expect(posts().map(({ path }) => path)).toEqual([
          `${BASE}/confirmations`,
          `${BASE}/nodes/${NODE}/remove`,
        ]);
        expect(url()).toBe(`/orgs/${ORG}/servers`);
      });

      it('deletes it there once it left Shipkeep, with a confirmation of its own', async () => {
        volumes = () => json({ items: [volume], truncated: false });
        await ask();
        box()?.click();
        await settle();
        expect(words()).toContain('These volumes are erased with its disk.');
        fill('confirm-name', 'edge-1');
        await submit('#confirm-name');
        expect(posts().map(({ path, body }) => [path, body])).toEqual([
          [`${BASE}/confirmations`, { action: 'node.remove', target: NODE, name: 'edge-1' }],
          [
            `${BASE}/nodes/${NODE}/remove`,
            { confirmation: 'confirmation-fixture', volumes: ['v1'] },
          ],
          [
            `${BASE}/confirmations`,
            { action: 'provider_server.delete', target: ORDER.id, name: 'edge-1' },
          ],
          [DELETE, { confirmation: 'confirmation-fixture' }],
        ]);
        expect(url()).toBe(`/orgs/${ORG}/servers/new?order=${ORDER.id}`);
        expect(element().textContent).toContain('edge-1 is deleted');
      });

      it('keeps it at Hetzner when it could not leave Shipkeep', async () => {
        removal = () => json({ status: 409, code: 'conflict' }, 409);
        await ask();
        box()?.click();
        fill('confirm-name', 'edge-1');
        await submit('#confirm-name');
        expect(sent().at(-1)?.path).toBe(`${BASE}/nodes/${NODE}/remove`);
        expect(dialog()).not.toBeNull();
      });

      it('says that it still costs when Hetzner could not be asked', async () => {
        routes[`POST ${DELETE}`] = () => json({}, 503);
        await ask();
        box()?.click();
        fill('confirm-name', 'edge-1');
        await submit('#confirm-name');
        expect(element().textContent).toContain('edge-1 left Shipkeep');
        expect(element().textContent).toContain('It goes on costing you €8.99 a month');
      });

      it('knows one that was connected by hand by its address', async () => {
        order = { ...ORDER, name: 'web-1', address: '203.0.113.24' };
        nodes = [{ ...node, publicAddresses: ['203.0.113.24'] }, other];
        await harness.navigateByUrl('/orgs/0190f5a8-7b1c-7e2d-8f3a-0000000000dd/servers');
        await harness.navigateByUrl(`/orgs/${ORG}/servers`);
        await settle();
        expect(element().textContent).not.toContain('Ordered at Hetzner, not in the list');
        await ask();
        expect(box()).not.toBeNull();
      });

      it('leaves the choice to an owner', async () => {
        vi.spyOn(TestBed.inject(ShellContext), 'roleIn').mockReturnValue('admin');
        await ask();
        expect(box()).toBeNull();
        expect(words()).toContain('Only an owner of the organization can delete it there.');
      });

      it('removes it all the same when its order cannot be read, and says so', async () => {
        routes[`GET ${BASE}/server-orders`] = () => json({}, 503);
        await ask();
        expect(words()).toContain('could not read whether it was ordered at Hetzner');
        fill('confirm-name', 'edge-1');
        expect(action()?.disabled).toBe(false);
      });
    });
  });

  it('names the servers ordered at Hetzner that are not in the list, and follows them', async () => {
    const order = { ...ORDER, pairingId: null };
    const listed = { ...ORDER, id: 'listed', name: 'edge-1', nodeId: NODE };
    routes[`GET ${BASE}/server-orders`] = () => json({ items: [order, listed] });
    await harness.navigateByUrl('/orgs/0190f5a8-7b1c-7e2d-8f3a-0000000000dd/servers');
    await harness.navigateByUrl(`/orgs/${ORG}/servers`);
    await settle();
    const orders = () =>
      element()
        .querySelector('section[aria-labelledby="open-orders-title"]')
        ?.textContent.replace(/\s+/g, ' ');
    expect(orders()).toContain('web-1');
    expect(orders()).toContain('Created, and not connected yet · €8.99 a month');
    expect(orders()).not.toContain('edge-1');
    element().querySelector<HTMLAnchorElement>('a[aria-label="Follow web-1"]')?.click();
    await settle();
    expect(url()).toBe(`/orgs/${ORG}/servers/new?order=${ORDER.id}`);
    expect(element().querySelector('h1')?.textContent).toBe('Server ordered at Hetzner');
    expect(element().textContent).toContain('It did not present itself within the hour');
  });

  it('edits the public addresses of a server, with field messages for refused values', async () => {
    const table = () =>
      element().querySelector('[role="region"][aria-label="Servers"]')?.textContent ?? '';
    expect(table()).toContain('not set');
    await open(`/${NODE}`);
    element()
      .querySelector<HTMLButtonElement>('button[aria-label="Edit the public addresses of edge-1"]')
      ?.click();
    await settle();
    const field = () => element().querySelector<HTMLTextAreaElement>('#public-addresses');
    const error = () => element().querySelector('#addresses-error')?.textContent.trim() ?? '';
    expect(document.activeElement).toBe(field());
    expect(field()?.getAttribute('aria-describedby')).toContain('addresses-error');

    // A typo is caught before anything is sent.
    fill('public-addresses', '8.8.8.8\nedge-1.example.com');
    await submit('#public-addresses');
    expect(error()).toBe('Address 2 is not an IP address.');
    expect(field()?.getAttribute('aria-invalid')).toBe('true');
    // The page itself asks for a check from the Internet: only the addresses are counted here.
    const sent = () =>
      requests.filter((r) => r.method === 'POST' && r.path.endsWith('/public-addresses'));
    expect(sent()).toEqual([]);

    // The API decides what is public, and the message names the position it refused.
    fill('public-addresses', '8.8.8.8\n10.0.0.5');
    await submit('#public-addresses');
    expect(error()).toBe('Address 2 is private or reserved. Enter the address visitors reach.');

    fill('public-addresses', ' 8.8.8.8\n\n2606:4700:4700::1111 ');
    expect(error()).toBe('');
    await submit('#public-addresses');
    expect(sent().map((r) => r.body)).toEqual([
      { publicAddresses: ['8.8.8.8', '10.0.0.5'] },
      { publicAddresses: ['8.8.8.8', '2606:4700:4700::1111'] },
    ]);
    expect(field()).toBeNull();
    await open('');
    expect(table()).toContain('8.8.8.8');
    expect(table()).toContain('+1 more');
  });

  it('charts a server against what it has, in a section of its own', async () => {
    await open(`/${NODE}`);
    expect(element().querySelector('#node-metrics-title')).toBeNull();
    await open(`/${NODE}?section=metrics`);
    const panel = () =>
      (
        element().querySelector('section[aria-labelledby="node-metrics-title"]')?.textContent ?? ''
      ).replace(/\s+/g, ' ');
    expect(panel()).toContain('0.50 CPU');
    expect(panel()).toContain('of 4 CPU');
    expect(panel()).toContain('1.0 GiB');
    expect(panel()).toContain('of 8.0 GiB');
    expect(panel()).toContain('10 GiB');
    expect(panel()).toContain('1.5 KiB/s');
    expect(panel()).toContain('out 512 B/s');
    await open(`/${other.id}?section=metrics`);
    expect(panel()).toContain('1.00 CPU');
  });
});

describe('installer command boundary', () => {
  const pins = { installer: 'b'.repeat(64), amd64: 'c'.repeat(64), arm64: 'd'.repeat(64) };
  const token = { gatewayAddress: 'shipkeep.example.com:7443', caFingerprint: FINGERPRINT };
  it.each(["host'; touch /tmp/pwned; '", '$(id)', 'host:7443\n', 'host:7443 `id`'])(
    'rejects shell input %s',
    (gatewayAddress) => {
      expect(() =>
        installCommand('https://shipkeep.example.com', pins, { ...token, gatewayAddress }),
      ).toThrow();
    },
  );
  it('rejects HTTP and malformed digests; never includes the join token', () => {
    expect(() => installCommand('http://shipkeep.example.com', pins, token)).toThrow();
    expect(() =>
      installCommand(
        'https://shipkeep.example.com',
        { ...pins, installer: `${pins.installer}\n` },
        token,
      ),
    ).toThrow();
    const command = installCommand('https://shipkeep.example.com', pins, {
      ...token,
      token: TOKEN,
    } as typeof token);
    // A mismatch says so and runs nothing; the cleanup keeps the status of the step that failed.
    expect(command).toContain(
      "sha256sum --check --status || { echo 'shipkeep: installer checksum mismatch, nothing was run' >&2; false; }; } &&",
    );
    expect(command.trimEnd().endsWith('(exit "$shipkeep_install_status"); }')).toBe(true);
    expect(command.indexOf('rm -rf')).toBeGreaterThan(command.indexOf('sudo bash'));
    expect(command).not.toContain(TOKEN);
  });
});
