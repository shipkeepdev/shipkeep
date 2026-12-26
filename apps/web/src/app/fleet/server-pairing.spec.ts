import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { IDENTITY_FETCH } from '../identity/identity-api';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { ShellContext } from '../shell/shell-context';

import type { Pairing, PairingServer } from './fleet-api';
import { InstallCommand } from './install-command';
import { OpenPairings } from './open-pairings';
import { readOn } from './server-orders.spec-helpers';
import { ServerPairing } from './server-pairing';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-0000000000ab';
const PAIRING = '0190f5a8-7b1c-7e2d-8f3a-0000000000e1';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const BASE = `/api/v1/organizations/${ORG}`;
const PAIRINGS = `${BASE}/server-pairings`;
const COMMAND = 'cd "$(mktemp -d)"\nsudo bash install.sh --pairing reference.digest';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const mine: PairingServer = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000c1',
  state: 'waiting',
  sourceAddress: '203.0.113.24',
  facts: {
    hostname: 'ubuntu-noble-latest',
    system: 'Ubuntu 24.04.4 LTS',
    architecture: 'x86_64',
    processors: 8,
    memoryBytes: 31 * 2 ** 30,
    diskFreeBytes: 214 * 2 ** 30,
    diskTotalBytes: 240 * 2 ** 30,
  },
  suggestedName: 'ubuntu-noble-latest',
  suggestedPublicAddress: '203.0.113.24',
  name: null,
  publicAddress: null,
  presentedAt: '2026-12-24T18:24:00Z',
  step: null,
  stopped: false,
  nodeId: null,
};
const stranger: PairingServer = {
  ...mine,
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000c2',
  sourceAddress: '198.51.100.7',
  facts: { ...mine.facts, hostname: 'srv-41', processors: 2 },
  suggestedName: 'srv-41',
  suggestedPublicAddress: '198.51.100.7',
};

describe('adding a server', () => {
  let fixture: ComponentFixture<ServerPairing>;
  let pairing: Pairing;
  let routes: Partial<Record<string, () => Response>>;
  let requests: { method: string; path: string; body: unknown }[];
  let events: string[];
  let copied: string[];
  let build: () => Promise<unknown>;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    pairing = {
      id: PAIRING,
      state: 'open',
      expiresAt: '2026-12-24T19:24:00Z',
      attemptsLeft: 5,
      servers: [],
    };
    requests = [];
    events = [];
    copied = [];
    build = () =>
      Promise.resolve(() =>
        Promise.resolve({
          command: COMMAND,
          firstBoot: `#!/bin/bash\n${COMMAND}`,
          script: 'https://panel.example.com/install/0123456789ab.sh',
        }),
      );
    routes = {
      [`POST ${PAIRINGS}`]: () =>
        json(
          {
            id: PAIRING,
            reference: 'Zk3vQ0xTq8mB2nWc7LrYdA',
            expiresAt: pairing.expiresAt,
            caFingerprint: `sha256:${'a'.repeat(64)}`,
            gatewayAddress: 'panel.example.com:7443',
          },
          201,
        ),
      [`GET ${PAIRINGS}/${PAIRING}`]: () => json(pairing),
      [`POST ${PAIRINGS}/${PAIRING}/refuse`]: () => {
        pairing = { ...pairing, state: 'ended', servers: [] };
        return new Response(null, { status: 204 });
      },
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function settle(): Promise<void> {
    for (let i = 0; i < 8; i++) {
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    fixture.detectChanges();
  }
  /** What the page learns the next time it asks. */
  async function becomes(change: Partial<Pairing>): Promise<void> {
    pairing = { ...pairing, ...change };
    vi.advanceTimersByTime(2500);
    await settle();
  }
  async function show(pairingId?: string, mfa: boolean | null = false): Promise<void> {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: ShellContext, useValue: { mfa: () => mfa, roleIn: () => 'owner' } },
        { provide: InstallCommand, useValue: { pairing: () => build() } },
        {
          provide: PRIVATE_CLIPBOARD,
          useValue: (value: string) => {
            copied.push(value);
            return Promise.resolve();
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
            return routes[`${request.method} ${path}`]?.() ?? json({}, 404);
          },
        },
      ],
    });
    create(pairingId);
    await settle();
  }
  function create(pairingId?: string): void {
    fixture = TestBed.createComponent(ServerPairing);
    fixture.componentRef.setInput('organizationId', ORG);
    if (pairingId) fixture.componentRef.setInput('pairingId', pairingId);
    const { opened, closed, joined, manual } = fixture.componentInstance;
    opened.subscribe((id) => events.push(`opened ${id}`));
    closed.subscribe(() => events.push('closed'));
    joined.subscribe(() => events.push('joined'));
    manual.subscribe(() => events.push('manual'));
    fixture.detectChanges();
  }
  const element = () => fixture.nativeElement as HTMLElement;
  const words = () => element().textContent.replace(/\s+/g, ' ');
  const title = () => element().querySelector('h2')?.textContent.trim();
  const button = (name: string) =>
    [...element().querySelectorAll<HTMLElement>('button, a')].find(
      (one) => one.textContent.trim() === name,
    );
  async function press(name: string): Promise<void> {
    const found = button(name);
    if (!found) throw new Error(`missing ${name}`);
    found.click();
    await settle();
  }
  function fill(id: string, value: string): void {
    const input = element().querySelector<HTMLInputElement>(`#${id}`);
    if (!input) throw new Error(`missing ${id}`);
    input.value = value;
    input.dispatchEvent(new Event('input'));
  }
  const sent = (path: string) =>
    requests.filter((one) => one.method === 'POST' && one.path === path).map(({ body }) => body);
  const error = (field: string) =>
    element().querySelector(`#pairing-${field}-error`)?.textContent.trim();

  it('gives the same command as a first-boot script, and says where its code is', async () => {
    await show();
    const pressed = () =>
      [...element().querySelectorAll('.seg [aria-pressed="true"]')].map((one) =>
        one.textContent.trim(),
      );
    expect(pressed()).toEqual(['I have a server']);
    await press('Another provider');
    expect(pressed()).toEqual(['Another provider']);
    expect(element().querySelector('pre')?.textContent).toBe(`#!/bin/bash\n${COMMAND}`);
    expect(words()).toContain('sudo tail /var/log/cloud-init-output.log');
    await press('Copy the script');
    expect(copied).toEqual([`#!/bin/bash\n${COMMAND}`]);
    expect(words()).toContain('Script copied.');

    // Nobody has a terminal of that server open: the field says where its code is.
    await becomes({ servers: [mine] });
    expect(element().querySelector('label[for="pairing-code"]')?.textContent.trim()).toBe(
      'Code of the server',
    );
    expect(element().querySelector('#pairing-code-hint')?.textContent).toContain(
      '/var/log/cloud-init-output.log',
    );
  });

  describe('created at a provider', () => {
    const steps = () =>
      [...element().querySelectorAll('sk-guided-order ol > li')].map((one) =>
        one.textContent.replace(/\s+/g, ' ').trim(),
      );
    const host = (name: string) => {
      const label = [...element().querySelectorAll('sk-server-hosts label')].find((one) =>
        one.querySelector('img')?.alt.includes(name),
      );
      const radio = label?.querySelector('input');
      if (!radio) throw new Error(`missing ${name}`);
      return radio;
    };
    /** On a phone the button says less: both words are in it. */
    async function toCreate(): Promise<void> {
      [...element().querySelectorAll<HTMLElement>('.seg button')][1]?.click();
      await settle();
    }
    const labelled = (selector: string, name: string) => {
      const label = [...element().querySelectorAll(`${selector} label`)].find((one) =>
        one.textContent.includes(name),
      );
      const radio = label?.querySelector('input');
      if (!radio) throw new Error(`missing ${name}`);
      return radio;
    };
    const plan = (name: string) => labelled('sk-server-plans', name);
    const place = (name: string) => labelled('sk-server-places', name);
    const bill = () =>
      [...element().querySelectorAll('sk-server-bill dl > div')].map((one) =>
        [...one.children].map((part) => part.textContent.trim()).join(' '),
      );
    const current = () =>
      element().querySelector('[aria-current="step"]')?.textContent.replace(/\s+/g, '');
    /** The link opens the site of the provider: the test stays where it is. */
    async function order(name: string): Promise<void> {
      const link = button(`Order at ${name}`);
      link?.addEventListener('click', (event) => {
        event.preventDefault();
      });
      await press(`Order at ${name}`);
    }
    async function pick(name: string): Promise<void> {
      host(name).click();
      await settle();
    }

    it('shows the providers by their logo, from a price, and who orders there', async () => {
      routes[`GET ${BASE}/server-providers`] = () => json({ items: [] });
      await show();
      await toCreate();
      expect(host('Hetzner').checked).toBe(true);
      expect(element().querySelector('sk-server-creation')).not.toBeNull();
      expect(element().querySelector('pre')).toBeNull();
      const cards = [...element().querySelectorAll('sk-server-hosts label')].map((one) => [
        one.querySelector('img')?.getAttribute('src'),
        ...[...one.querySelectorAll('span.block')].map((line) => line.textContent.trim()),
      ]);
      expect(cards).toEqual([
        [
          '/hosts/hetzner.svg',
          'From €5.99 a month',
          'Europe, United States, Singapore',
          'Ordered here, installed by Shipkeep.',
        ],
        [
          '/hosts/enzonic.svg',
          'From $2.93 a month',
          'Europe, United States, Asia',
          'Ordered on their site, then one command to run.',
        ],
        [
          '/hosts/ishosting.svg',
          'From $19.18 a month, IPv4 address not included',
          'More than 40 locations',
          'Ordered on their site, then one command to run.',
        ],
      ]);
      expect(words()).toContain('Enzonic and is*hosting sponsor Shipkeep.');
    });

    it('keeps the focus on the choice when what follows it changes', async () => {
      routes[`GET ${BASE}/server-providers`] = () => json({ items: [] });
      await show();
      await toCreate();
      host('Enzonic').focus();
      await pick('Enzonic');
      expect(document.activeElement).toBe(host('Enzonic'));
      host('Hetzner').focus();
      await pick('Hetzner');
      expect(element().querySelector('sk-server-creation')).not.toBeNull();
      expect(document.activeElement).toBe(host('Hetzner'));
    });

    it('says what a server costs and who is paid before it gives a command', async () => {
      await show();
      await toCreate();
      await pick('Enzonic');
      expect(current()).toBe('1Server');
      expect(element().querySelector('pre')).toBeNull();
      // The address that visitors need is in the price, on its own line.
      expect(bill()).toEqual([
        'VPS M, Europe $3.87',
        'Dedicated IPv4 address $1.00',
        'Every month, before tax $4.87',
        'With the code, the first 6 months $3.32',
      ]);
      expect(plan('VPS M').checked).toBe(true);
      expect(words()).toContain(`Read on ${readOn()}; what counts is their page.`);
      expect(words()).toContain('Shipkeep adds nothing to the price.');
      // The discount of the sponsor, on its card and with its code.
      expect(
        [...element().querySelectorAll('sk-server-hosts .pill')].map((one) =>
          one.textContent.trim(),
        ),
      ).toEqual(['40% off', '20% off']);
      expect(words()).toContain('40% off for 6 months');
      expect(words()).toContain('Enter the code when you pay. On monthly plans, once per account.');
      await press('SHIPKEEP40');
      expect(copied).toEqual(['SHIPKEEP40']);
      expect(words()).toContain('Code copied.');
      // The next code is not the one that was copied.
      await pick('is*hosting');
      expect(button('SHIPKEEP20')).toBeDefined();
      expect(words()).not.toContain('Code copied.');
      await pick('Enzonic');
      expect(button('Offers of the day')?.getAttribute('href')).toBe(
        'https://docs.shipkeep.dev/guides/create-a-server-at-a-partner/',
      );
      expect(button('See all their servers')?.getAttribute('href')).toBe(
        'https://vps.enzonic.com/pricing',
      );

      plan('VPS XL').click();
      place('Asia').click();
      await settle();
      expect(bill()).toEqual([
        'VPS XL, Asia $15.31',
        'Dedicated IPv4 address Included',
        'Every month, before tax $15.31',
        'With the code, the first 6 months $9.19',
      ]);
      const order = button('Order at Enzonic');
      expect(order?.getAttribute('href')).toBe(
        'https://vps.panel.enzonic.com/new?plan_id=85&region=asia',
      );
      expect(order?.getAttribute('target')).toBe('_blank');
      expect(order?.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('does not guess what a price list leaves out', async () => {
      await show();
      await toCreate();
      await pick('is*hosting');
      expect(bill()).toEqual([
        'Medium $39.98',
        'IPv4 address See their page',
        'Every month, without the IPv4 address $39.98',
        'With the code, the first month $31.98',
      ]);
      expect(element().querySelector('sk-server-places')).toBeNull();
      expect(button('Order at is*hosting')?.getAttribute('href')).toBe(
        'https://ishosting.com/en/vps/158_1m',
      );
    });

    it('gives the command once the server is ordered', async () => {
      await show();
      await toCreate();
      await pick('Enzonic');
      await order('Enzonic');
      expect(current()).toBe('2Command');
      expect(document.activeElement?.textContent.trim()).toBe('Add a server');
      expect(words()).toContain('VPS M at $4.87 a month');
      expect(steps()[0]).toContain('Finish the order on their page');
      expect(steps()[0]).toContain('A dedicated IPv4 address');
      expect(steps()[0]).toContain('SHIPKEEP40');
      expect(steps()[1]).toContain('The Terminal tab of the server');
      expect(button('Open their page again')?.getAttribute('href')).toBe(
        'https://vps.panel.enzonic.com/new?plan_id=79&region=europe',
      );
      expect(element().querySelector('pre')?.textContent).toBe(COMMAND);
      expect(words()).toContain('It appears here as soon as the command runs.');

      // Another choice, then a server that was ordered before: the command stays the same.
      await press('Choose another server');
      expect(element().querySelector('pre')).toBeNull();
      expect(host('Enzonic').checked).toBe(true);
      await pick('is*hosting');
      await press('I already have it: show the command');
      expect(words()).toContain('The server you ordered there');
      expect(button('Open their page again')?.getAttribute('href')).toBe(
        'https://ishosting.com/en/vps',
      );
      expect(sent(PAIRINGS)).toHaveLength(1);

      // Its code is read in a terminal that is open, as on any server.
      await becomes({ servers: [mine] });
      expect(current()).toBe('3Confirmation');
      expect(element().querySelector('label[for="pairing-code"]')?.textContent.trim()).toBe(
        'Code shown in your terminal',
      );
    });

    it('makes no command while a server is chosen, then one', async () => {
      routes[`GET ${BASE}/server-providers`] = () => json({ items: [] });
      await show();
      fixture.destroy();
      const kept = TestBed.inject(OpenPairings);
      kept.forget(ORG);
      kept.place.set('hetzner');
      create();
      await settle();
      await pick('is*hosting');
      expect(sent(PAIRINGS)).toHaveLength(1);
      await order('is*hosting');
      expect(sent(PAIRINGS)).toHaveLength(2);
      expect(element().querySelector('pre')?.textContent).toBe(COMMAND);
      // Coming back to the tab it is on changes nothing.
      await toCreate();
      expect(words()).toContain('Medium at $39.98 a month, without the IPv4 address');
      // The next server is another purchase.
      await becomes({
        state: 'confirmed',
        servers: [{ ...mine, state: 'confirmed', name: 'web-1', nodeId: NODE }],
      });
      expect(kept.bought.of(ORG)).toBeNull();
    });

    it('keeps what was bought to its organization, until its server joins', async () => {
      routes[`POST /api/v1/organizations/${OTHER}/server-pairings`] = () => json({}, 503);
      await show();
      await toCreate();
      await pick('Enzonic');
      await order('Enzonic');
      fixture.componentRef.setInput('organizationId', OTHER);
      await settle();
      expect(current()).toBe('1Server');
      fixture.componentRef.setInput('organizationId', ORG);
      await settle();
      expect(current()).toBe('2Command');
      expect(words()).toContain('VPS M at $4.87 a month');

      // Over before a server ran it: the one that was bought still needs a command.
      fixture.destroy();
      pairing = { ...pairing, state: 'ended' };
      create();
      await settle();
      expect(sent(PAIRINGS)).toHaveLength(2);
      expect(current()).toBe('2Command');
      expect(words()).toContain('VPS M at $4.87 a month');
    });

    it.each(['joined', 'deleted since'])(
      'begins with a choice after a server whose command is %s',
      async (state) => {
        await show();
        await toCreate();
        await pick('Enzonic');
        await order('Enzonic');
        // The card is closed meanwhile.
        fixture.destroy();
        const joined = { ...mine, state: 'confirmed' as const, name: 'web-1', nodeId: NODE };
        pairing = { ...pairing, state: 'confirmed', servers: [joined] };
        if (state !== 'joined')
          routes[`GET ${PAIRINGS}/${PAIRING}`] = () =>
            json({ title: 'Not found', status: 404 }, 404);
        create();
        await settle();
        expect(sent(PAIRINGS)).toHaveLength(1);
        expect(current()).toBe('1Server');
      },
    );
  });

  it('shows a command without a secret, then the server that ran it', async () => {
    await show();
    expect(events).toEqual([`opened ${PAIRING}`]);
    expect(element().querySelector('pre')?.textContent).toBe(COMMAND);
    expect(button('Read the script')?.getAttribute('href')).toBe(
      'https://panel.example.com/install/0123456789ab.sh',
    );
    expect(words()).toContain('Waiting for the server');
    await press('Copy the command');
    expect(copied).toEqual([COMMAND]);
    expect(words()).toContain('Command copied.');

    await becomes({ servers: [mine] });
    expect(title()).toBe('A server presents itself');
    for (const fact of ['203.0.113.24', 'ubuntu-noble-latest', '8 processors, 31 GiB of memory'])
      expect(words()).toContain(fact);
    // The page cannot show the code: it never gets it.
    expect(element().querySelector<HTMLInputElement>('#pairing-code')?.value).toBe('');
    expect(element().querySelector<HTMLInputElement>('#pairing-name')?.value).toBe(
      'ubuntu-noble-latest',
    );
  });

  it('accepts it with the code, a name, the address and the password', async () => {
    pairing = { ...pairing, servers: [mine] };
    routes[`POST ${PAIRINGS}/${PAIRING}/accept`] = () => {
      pairing = {
        ...pairing,
        state: 'confirmed',
        servers: [{ ...mine, state: 'confirmed', name: 'web-1' }],
      };
      return json({ outcome: 'found', serverId: mine.id, attemptsLeft: null });
    };
    await show(PAIRING, true);
    // Nothing is sent before the form is whole, and each field says what it needs.
    await press('Add this server');
    expect(sent(`${PAIRINGS}/${PAIRING}/accept`)).toEqual([]);
    expect(error('code')).toBe('Type the six letters that your terminal shows.');
    expect(error('password')).toBe('Type your password.');
    expect(error('totp')).toBe('Type the code your app shows.');
    fill('pairing-code', 'ktr hxb');
    fill('pairing-name', 'web-1');
    fill('pairing-password', 'correct horse');
    fill('pairing-totp', '482915');
    // A refresh meanwhile keeps what was typed.
    await becomes({});
    expect(element().querySelector<HTMLInputElement>('#pairing-name')?.value).toBe('web-1');
    await press('Add this server');
    expect(sent(`${PAIRINGS}/${PAIRING}/accept`)).toEqual([
      {
        code: 'ktr hxb',
        name: 'web-1',
        publicAddress: '203.0.113.24',
        password: 'correct horse',
        totp: '482915',
      },
    ]);
    expect(title()).toBe('Installing web-1');
  });

  it('counts wrong codes, and says when the command is over', async () => {
    pairing = { ...pairing, servers: [mine] };
    let left = 1;
    routes[`POST ${PAIRINGS}/${PAIRING}/accept`] = () =>
      json({ outcome: 'wrong', serverId: null, attemptsLeft: left });
    await show(PAIRING);
    fill('pairing-code', 'BBBBBB');
    fill('pairing-password', 'correct horse');
    await press('Add this server');
    expect(error('code')).toBe('No server shows this code. 1 attempt left.');
    left = 0;
    pairing = { ...pairing, state: 'ended', attemptsLeft: 0 };
    await press('Add this server');
    expect(title()).toBe('This command is over');
    expect(words()).toContain('Five codes were wrong');
  });

  it('explains a refusal next to its field, and lets it be corrected', async () => {
    pairing = { ...pairing, servers: [mine] };
    const refusals = [
      ['node_name_taken', 409, 'name', 'Another server has this name.'],
      ['node_public_address_not_public', 400, 'address', /^Enter the public address/],
      ['pairing_code_invalid', 400, 'code', /^Type the six letters/],
    ] as const;
    let refusal: (typeof refusals)[number] = refusals[0];
    routes[`POST ${PAIRINGS}/${PAIRING}/accept`] = () =>
      json({ status: refusal[1], code: refusal[0] }, refusal[1]);
    await show(PAIRING);
    fill('pairing-code', 'KTRHXB');
    fill('pairing-password', 'correct horse');
    for (refusal of refusals) {
      await press('Add this server');
      expect(error(refusal[2])).toMatch(refusal[3]);
      expect(element().querySelector('.alert')).toBeNull();
    }
    // The message goes with the value it was about.
    fill('pairing-code', 'KTRHXC');
    await settle();
    expect(error('code')).toBe('');
  });

  it('asks which of several servers is the right one, by its code', async () => {
    pairing = { ...pairing, servers: [stranger, mine] };
    routes[`POST ${PAIRINGS}/${PAIRING}/code`] = () =>
      json({ outcome: 'found', serverId: mine.id, attemptsLeft: null });
    await show(PAIRING);
    expect(title()).toBe('Two servers present themselves');
    expect(words()).toContain('198.51.100.7');
    // Neither can be accepted from here: only the code says which one it is.
    expect(button('Add this server')).toBeUndefined();
    fill('pairing-code', 'KTR-HXB');
    await press('Continue');
    expect(sent(`${PAIRINGS}/${PAIRING}/code`)).toEqual([{ code: 'KTR-HXB' }]);
    expect(words()).toContain('Your code designates this one. The others will be refused.');
    expect(words()).not.toContain('198.51.100.7');
    expect(element().querySelector<HTMLInputElement>('#pairing-code')?.value).toBe('KTR-HXB');
    expect(element().querySelector<HTMLInputElement>('#pairing-address')?.value).toBe(
      '203.0.113.24',
    );
  });

  it('refuses a server, then makes another command', async () => {
    pairing = { ...pairing, servers: [mine] };
    await show(PAIRING);
    await press('Refuse');
    expect(sent(`${PAIRINGS}/${PAIRING}/refuse`)).toHaveLength(1);
    expect(title()).toBe('This command is over');
    expect(words()).toContain('Nothing was installed.');
    await press('Make another command');
    expect(sent(PAIRINGS)).toHaveLength(1);
    expect(element().querySelector('pre')?.textContent).toBe(COMMAND);
  });

  it('follows the installation, where it stopped and how to go on', async () => {
    const accepted: PairingServer = { ...mine, state: 'confirmed', name: 'web-1' };
    await show();
    await becomes({ state: 'confirmed', servers: [{ ...accepted, step: 'caddy' }] });
    expect(title()).toBe('Installing web-1');
    expect(words()).toContain('You can close this page');
    await becomes({ servers: [{ ...accepted, step: 'docker', stopped: true }] });
    expect(words()).toContain('The installation stopped at Docker');
    await press('Copy the command');
    expect(copied).toEqual([COMMAND]);

    routes[`POST ${BASE}/nodes/${NODE}/reachability`] = () =>
      json({
        state: 'closed',
        reason: null,
        addresses: [{ address: '203.0.113.24', http: 'silent', https: 'silent' }],
      });
    await becomes({ servers: [{ ...accepted, step: 'agent', nodeId: NODE }] });
    expect(events).toContain('joined');
    expect(title()).toBe('web-1 is ready, but closed to visitors');
    expect(words()).toContain('Nothing answers from the internet on ports 80 and 443');
    routes[`POST ${BASE}/nodes/${NODE}/reachability`] = () =>
      json({
        state: 'reached',
        reason: null,
        addresses: [{ address: '203.0.113.24', http: 'answered', https: 'answered' }],
      });
    await press('Check again');
    expect(title()).toBe('web-1 is ready');
    expect(button('Deploy an application')?.getAttribute('href')).toBe(`/orgs/${ORG}/new`);
    // Settled: the page stops asking.
    const asked = requests.length;
    vi.advanceTimersByTime(60_000);
    await settle();
    expect(requests).toHaveLength(asked);
  });

  it('comes back to the command it left, without asking for another one', async () => {
    await show();
    fixture.destroy();
    create();
    await settle();
    expect(sent(PAIRINGS)).toHaveLength(1);
    expect(element().querySelector('pre')?.textContent).toBe(COMMAND);
  });

  it('says after a reload that the command was shown, and offers another', async () => {
    await show(PAIRING);
    expect(element().querySelector('pre')).toBeNull();
    expect(words()).toContain('The command was shown when it was made.');
    await press('Make another command');
    // The one nobody ran does not wait for a stranger.
    expect(sent(`${PAIRINGS}/${PAIRING}/refuse`)).toHaveLength(1);
    expect(element().querySelector('pre')?.textContent).toBe(COMMAND);
  });

  it('gives a token where the command cannot be made, and to who asks for one', async () => {
    build = () => Promise.reject(new Error('no manifest'));
    await show();
    expect(events).toEqual(['manual']);
    expect(sent(PAIRINGS)).toEqual([]);
  });

  it('says that the servers of the organization are counted, before a command is run', async () => {
    routes[`POST ${PAIRINGS}`] = () =>
      json({ status: 409, code: 'quota_exceeded', details: { quota: 'servers' } }, 409);
    await show();
    expect(element().querySelector('.alert')?.textContent).toContain(
      'reached its limit of servers',
    );
    expect(element().querySelector('pre')).toBeNull();
  });

  it('keeps what it shows while the control plane does not answer', async () => {
    await show();
    routes[`GET ${PAIRINGS}/${PAIRING}`] = () => json({}, 503);
    await becomes({});
    expect(words()).not.toContain('does not answer');
    await becomes({});
    expect(words()).toContain('The control plane does not answer. This page keeps asking.');
    expect(element().querySelector('pre')?.textContent).toBe(COMMAND);
    routes[`GET ${PAIRINGS}/${PAIRING}`] = () => json(pairing);
    await becomes({});
    expect(words()).not.toContain('does not answer');
  });
});
