import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { IDENTITY_FETCH } from '../identity/identity-api';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';

import { ApplicationDomainEditor } from './application-domain-editor';
import { type FleetNode } from './fleet-api';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const BASE = `/api/v1/organizations/${ORG}/nodes/${NODE}`;
const CHECK = `POST ${BASE}/application-domain/check`;
const SAVE = `POST ${BASE}/application-domain`;
const node = (change: Partial<FleetNode> = {}): FleetNode =>
  ({
    id: NODE,
    name: 'edge-1',
    status: 'ready',
    labels: {},
    facts: {},
    publicAddresses: ['8.8.8.8'],
    applicationDomain: null,
    ...change,
  }) as FleetNode;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answers = (match: string, addresses: string[], status = 'public') =>
  json({ hostname: 'check.apps.example.com', status, match, addresses });

describe('the domain of a server, in its form', () => {
  let fixture: ComponentFixture<ApplicationDomainEditor>;
  let routes: Partial<Record<string, () => Response>>;
  let sent: { route: string; body: unknown }[];
  let saved: FleetNode[];
  let copied: string[];

  async function render(change: Partial<FleetNode> = {}): Promise<void> {
    sent = [];
    saved = [];
    copied = [];
    TestBed.configureTestingModule({
      imports: [ApplicationDomainEditor],
      providers: [
        {
          provide: PRIVATE_CLIPBOARD,
          useValue: (text: string) => {
            copied.push(text);
            return Promise.resolve();
          },
        },
        {
          provide: IDENTITY_FETCH,
          useValue: async (request: Request) => {
            const route = `${request.method} ${new URL(request.url).pathname}`;
            const text = request.method === 'GET' ? '' : await request.clone().text();
            sent.push({ route, body: text ? (JSON.parse(text) as unknown) : undefined });
            return routes[route]?.() ?? json({}, 404);
          },
        },
      ],
    });
    fixture = TestBed.createComponent(ApplicationDomainEditor);
    fixture.componentRef.setInput('organizationId', ORG);
    fixture.componentRef.setInput('node', node(change));
    fixture.componentInstance.saved.subscribe((next) => saved.push(next));
    await settle();
  }
  const element = () => fixture.nativeElement as HTMLElement;
  const text = () => element().textContent.replace(/\s+/g, ' ');
  async function settle(): Promise<void> {
    for (let round = 0; round < 6; round++) {
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((resolve) => setTimeout(resolve));
    }
    fixture.detectChanges();
  }
  async function type(value: string): Promise<void> {
    const field = element().querySelector<HTMLInputElement>('#application-domain');
    if (!field) throw new Error('No field');
    field.value = value;
    field.dispatchEvent(new Event('input'));
    await settle();
  }
  async function click(name: string): Promise<void> {
    const button = [...element().querySelectorAll('button')].find(
      (one) => one.textContent.trim() === name || one.getAttribute('aria-label') === name,
    );
    if (!button) throw new Error(`No button ${name}: ${text()}`);
    button.click();
    await settle();
  }

  beforeEach(() => {
    routes = {
      [CHECK]: () => answers('serving', ['8.8.8.8']),
      [SAVE]: () => json(node({ applicationDomain: 'apps.example.com' })),
    };
  });

  it('shows the record to create, and saves the domain once the record leads there', async () => {
    await render();
    await type(' *.Apps.example.com ');
    expect(text()).toContain('*.apps.example.com');
    await click('Copy *.apps.example.com');
    await click('Copy 8.8.8.8');
    expect(copied).toEqual(['*.apps.example.com', '8.8.8.8']);
    expect(text()).toContain('Copied.');
    await click('Check and save');
    expect(sent).toEqual([
      { route: CHECK, body: { domain: 'apps.example.com' } },
      { route: SAVE, body: { domain: 'apps.example.com' } },
    ]);
    expect(saved).toEqual([node({ applicationDomain: 'apps.example.com' })]);
  });

  it('asks before it saves a domain whose record leads elsewhere', async () => {
    routes[CHECK] = () => answers('elsewhere', ['1.1.1.1']);
    await render();
    await type('apps.example.com');
    await click('Check and save');
    expect(text()).toContain('The record leads to 1.1.1.1, not to this server.');
    expect(saved).toEqual([]);
    // Another domain is another question.
    await type('apps.example.org');
    expect(text()).toContain('Check and save');
    await type('apps.example.com');
    await click('Save it anyway');
    expect(sent.map(({ route }) => route)).toEqual([CHECK, SAVE]);
    expect(saved).toHaveLength(1);
  });

  it('only looks when asked to, as often as asked', async () => {
    let match = 'elsewhere';
    routes[CHECK] = () => answers(match, ['8.8.8.8']);
    await render();
    await type('apps.example.com');
    await click('Check the record');
    match = 'serving';
    await click('Check the record');
    expect(text()).toContain('The record leads to this server.');
    expect(sent.map(({ route }) => route)).toEqual([CHECK, CHECK]);
  });

  it('says why an address pasted from a browser is no domain', async () => {
    await render();
    const save = () =>
      [...element().querySelectorAll('button')].find((one) => one.type === 'submit')?.disabled;
    expect(save()).toBe(true);
    await type('https://apps.example.com');
    expect(save()).toBe(false);
    await click('Check and save');
    expect(text()).toContain('Enter a full name such as apps.example.com.');
    expect(sent).toEqual([]);
  });

  it('refuses here what is no domain, and says what the API refused', async () => {
    await render();
    await type('https://apps.example.com');
    await click('Check the record');
    expect(element().querySelector('#domain-error')?.textContent).toContain('Enter a full name');
    expect(sent).toEqual([]);
    routes[SAVE] = () =>
      json({ code: 'node_application_domain_taken', title: 'Conflict', status: 409 }, 409);
    await type('apps.example.com');
    await click('Check and save');
    expect(element().querySelector('#domain-error')?.textContent).toContain(
      'Another server of the organization has this domain already.',
    );
    expect(element().querySelector('.alert')).toBeNull();
    // Another domain can be tried at once.
    routes[SAVE] = () => json(node({ applicationDomain: 'web.example.com' }));
    await type('web.example.com');
    await click('Check and save');
    expect(saved).toHaveLength(1);
  });

  it('declares the address suggested first, for a server that has none', async () => {
    routes[`GET ${BASE}/suggested-addresses`] = () =>
      json({ addresses: ['9.9.9.9'], source: 'connection' });
    routes[`POST ${BASE}/public-addresses`] = () => json(node({ publicAddresses: ['9.9.9.9'] }));
    await render({ publicAddresses: [] });
    expect(text()).toContain('This server has no public address yet');
    expect(text()).toContain('9.9.9.9 · where its agent connects from');
    await click('Use this address');
    expect(sent.at(-1)?.body).toEqual({ publicAddresses: ['9.9.9.9'] });
    await type('apps.example.com');
    expect(text()).toContain('9.9.9.9');
    expect(text()).toContain('*.apps.example.com');
  });

  it('removes the domain after a confirmation', async () => {
    routes[SAVE] = () => json(node());
    await render({ applicationDomain: 'apps.example.com' });
    await click('Remove the domain');
    expect(sent).toEqual([]);
    expect(text()).toContain('gets a test one in plain HTTP');
    await click('Confirm the removal');
    expect(sent).toEqual([{ route: SAVE, body: { domain: null } }]);
    expect(saved).toEqual([node()]);
  });
});
