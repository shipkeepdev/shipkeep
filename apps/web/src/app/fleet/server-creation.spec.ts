import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { IDENTITY_FETCH } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';

import {
  fakeApi,
  type FakeRoutes,
  json,
  Screen,
  type SentRequest,
} from './fleet-page.spec-helpers';
import { OpenPairings } from './open-pairings';
import { ServerCreation } from './server-creation';
import { OFFERS, ORDER, PROVIDER, readOn } from './server-orders.spec-helpers';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-0000000000ab';
const BASE = `/api/v1/organizations/${ORG}`;
const PROVIDERS = `${BASE}/server-providers`;
const OFFERED = `GET ${PROVIDERS}/${PROVIDER.id}/offers`;
const ORDERED = `POST ${PROVIDERS}/${PROVIDER.id}/orders`;
const KEY = `fake${'A'.repeat(56)}x7Kd`;
const problem = (code: string, status = 409) =>
  json({ type: 'about:blank', title: 'Refused', status, code, detail: 'Refused.' }, status);

describe('creating a server at Hetzner', () => {
  let fixture: ComponentFixture<ServerCreation>;
  let screen: Screen;
  let routes: FakeRoutes;
  let requests: SentRequest[];
  let ordered: string[];
  let turned: number;
  let role: string | null;
  let mfa: boolean;

  beforeEach(() => {
    requests = [];
    ordered = [];
    turned = 0;
    role = 'owner';
    mfa = false;
    routes = {
      [`GET ${PROVIDERS}`]: () => json({ items: [PROVIDER] }),
      [`GET ${BASE}/server-orders`]: () => json({ items: [] }),
      [OFFERED]: () => json(OFFERS),
      [ORDERED]: () => json(ORDER, 201),
    };
    TestBed.configureTestingModule({
      providers: [
        {
          provide: ShellContext,
          useValue: { mfa: () => mfa, roleIn: () => role, nodes: () => [{ name: 'web-1' }] },
        },
        { provide: IDENTITY_FETCH, useValue: fakeApi(routes, requests) },
      ],
    });
  });

  async function show(): Promise<void> {
    fixture = TestBed.createComponent(ServerCreation);
    fixture.componentRef.setInput('organizationId', ORG);
    fixture.componentInstance.ordered.subscribe(({ id }) => ordered.push(id));
    fixture.componentInstance.turned.subscribe(() => turned++);
    screen = new Screen(fixture);
    fixture.detectChanges();
    await screen.settle();
  }
  const sent = () => requests.filter(({ method }) => method === 'POST');

  it('leaves the money to the owners', async () => {
    role = 'admin';
    await show();
    expect(screen.words()).toContain('only an owner of the organization orders one');
    expect(screen.buttons()).toEqual([]);
    expect(sent()).toEqual([]);
  });

  it('connects the project of a key once, and shows what it sells', async () => {
    let connected: unknown[] = [];
    routes[`GET ${PROVIDERS}`] = () => json({ items: connected });
    routes[`POST ${PROVIDERS}`] = () => problem('provider_key_reads_only');
    await show();
    // What is sold comes first: the key is asked for something, at a price.
    expect(screen.words()).toContain('What you pay Hetzner');
    expect(screen.words()).toContain(`Read on ${readOn()}.`);
    screen.choose('CX43');
    expect(screen.words()).toContain('CX43€16.49');
    screen.choose('CX33');
    await screen.press('Connect Hetzner to order it');
    expect(turned).toBe(1);
    await screen.press('Back to the servers');
    expect(sent()).toEqual([]);
    screen.choose('CAX21');
    await screen.press('Connect Hetzner to order it');
    await screen.press('Connect Hetzner');
    expect(screen.words()).toContain('Paste the key that Hetzner shows once.');
    expect(screen.words()).toContain('Type your password.');
    expect(sent()).toEqual([]);

    screen.fill('provider-key', ` ${KEY}\n`);
    screen.fill('provider-password', 'correct horse');
    await screen.press('Connect Hetzner');
    expect(screen.input('provider-key').getAttribute('aria-invalid')).toBe('true');
    expect(screen.words()).toContain('This key only reads.');

    routes[`POST ${PROVIDERS}`] = () => {
      connected = [PROVIDER];
      return json(PROVIDER, 201);
    };
    screen.fill('provider-key', KEY);
    expect(screen.words()).not.toContain('This key only reads.');
    await screen.press('Connect Hetzner');
    expect(sent().at(-1)?.body).toEqual({
      provider: 'hetzner',
      key: KEY,
      password: 'correct horse',
    });
    // What was chosen before the key, at the price of the day.
    expect(screen.button('Order at €10.99 a month')).toBeDefined();
    expect(screen.input('order-name').value).toBe('web-2');
    // The key is nowhere on the page any more, but for its end.
    expect(screen.element.innerHTML).not.toContain(KEY);
    expect(screen.words()).toContain('Change the Hetzner key, which ends in x7Kd');
  });

  it('orders what is on the screen, at the price that is on the screen', async () => {
    await show();
    // web-1 is taken, the first model is sold out, and the only key is the person's.
    expect(screen.input('order-name').value).toBe('web-2');
    expect(screen.words()).toContain('CX33 in Nuremberg, Ubuntu 24.04');
    expect(screen.words()).toContain('IPv4 addressIncluded');
    expect(screen.words()).toContain('A month at most, before tax €8.99');
    expect(screen.words()).toContain('With tax €10.70');
    expect(screen.words()).toContain('See the 2 other models');
    screen.choose('CPX22');
    expect(screen.words()).toContain('A month at most, before tax €19.99');
    expect(screen.words()).not.toContain('With tax');
    screen.fill('order-name', 'web server');
    await screen.press('Order at €19.99 a month');
    expect(screen.words()).toContain('Name it with 3 to 40 lowercase letters');
    expect(screen.words()).toContain('Type your password.');
    expect(sent()).toEqual([]);

    screen.fill('order-name', 'shop');
    screen.fill('order-password', 'correct horse');
    await screen.press('Order at €19.99 a month');
    expect(sent()).toEqual([
      {
        method: 'POST',
        path: `${PROVIDERS}/${PROVIDER.id}/orders`,
        body: {
          name: 'shop',
          type: 'cpx22',
          place: 'nbg1',
          currency: 'EUR',
          monthly: { net: 1999, gross: 1999 },
          publicKeys: [7],
          password: 'correct horse',
        },
      },
    ]);
    expect(ordered).toEqual([ORDER.id]);
  });

  it('keeps the model in another place that sells it, and chooses one otherwise', async () => {
    await show();
    screen.choose('Singapore');
    expect(screen.button('Order at €12.99 a month')).toBeDefined();
    screen.choose('Nuremberg');
    screen.choose('CAX21');
    screen.choose('Singapore');
    expect(screen.words()).toContain('CPX22 in Singapore');
  });

  it('asks which key opens the server when there are several', async () => {
    routes[OFFERED] = () =>
      json({ ...OFFERS, publicKeys: [...OFFERS.publicKeys, { id: 8, name: 'Desktop' }] });
    await show();
    screen.fill('order-password', 'correct horse');
    await screen.press('Order at €8.99 a month');
    expect(screen.words()).toContain('Choose the key that opens the server to you.');
    expect(sent()).toEqual([]);
  });

  it('asks for the code of an account that has one, and again after a refusal', async () => {
    mfa = true;
    await show();
    screen.fill('order-password', 'correct horse');
    await screen.press('Order at €8.99 a month');
    expect(screen.words()).toContain('Type the code your app shows.');
    routes[ORDERED] = () => problem('server_order_in_progress');
    screen.fill('order-totp', '123456');
    await screen.press('Order at €8.99 a month');
    expect(sent().at(-1)?.body).toMatchObject({ totp: '123456' });
    expect(screen.words()).toContain('Another order still waits for the answer of Hetzner.');
    expect(screen.input('order-totp').value).toBe('');
    expect(screen.input('order-password').value).toBe('correct horse');
  });

  it('shows the new price before it is asked to pay it', async () => {
    await show();
    routes[ORDERED] = () => problem('server_price_changed');
    routes[OFFERED] = () =>
      json({
        ...OFFERS,
        offers: OFFERS.offers.map((offer) =>
          offer.type === 'cx33' ? { ...offer, monthly: { net: 999, gross: 1189 } } : offer,
        ),
      });
    screen.fill('order-password', 'correct horse');
    await screen.press('Order at €8.99 a month');
    expect(screen.words()).toContain('The price went up while this page was open.');
    expect(screen.button('Order at €9.99 a month')).toBeDefined();
    expect(ordered).toEqual([]);
  });

  it('follows an order whose answer was lost, and never sends it again', async () => {
    let orders = [{ ...ORDER, id: '0190f5a8-7b1c-7e2d-8f3a-0000000000d0', name: 'web-2' }];
    routes[`GET ${BASE}/server-orders`] = () => json({ items: orders });
    routes[ORDERED] = () => json({}, 502);
    await show();
    screen.fill('order-name', 'web-2');
    screen.fill('order-password', 'correct horse');
    await screen.press('Order at €8.99 a month');
    // The only one of that name was there before: this one never left.
    expect(ordered).toEqual([]);
    expect(screen.element.querySelector('[role="alert"].alert')).not.toBeNull();

    routes[ORDERED] = () => {
      orders = [{ ...ORDER, name: 'web-2', state: 'sending' as const }, ...orders];
      return json({}, 502);
    };
    await screen.press('Order at €8.99 a month');
    expect(ordered).toEqual([ORDER.id]);
    expect(sent()).toHaveLength(2);
  });

  it('does not carry a choice to another organization', async () => {
    const other = `/api/v1/organizations/${OTHER}`;
    routes[`GET ${PROVIDERS}`] = () => json({ items: [] });
    routes[`GET ${other}/server-providers`] = () => json({ items: [PROVIDER] });
    routes[`GET ${other}/server-orders`] = () => json({ items: [] });
    routes[`GET ${other}/server-providers/${PROVIDER.id}/offers`] = () => json(OFFERS);
    await show();
    screen.choose('CAX21');
    await screen.press('Connect Hetzner to order it');
    await screen.press('Back to the servers');
    fixture.componentRef.setInput('organizationId', OTHER);
    await screen.settle();
    expect(screen.words()).toContain('CX33 in Nuremberg, Ubuntu 24.04');
  });

  it('begins again from what was chosen for an order that was refused', async () => {
    const { wanted } = TestBed.inject(OpenPairings);
    wanted.set(ORG, { name: 'shop', place: 'nbg1', type: 'cpx42' });
    await show();
    expect(screen.input('order-name').value).toBe('shop');
    // One of those behind the link, which is open then.
    expect(screen.words()).toContain('CPX42');
    expect(screen.button('Order at €69.99 a month')).toBeDefined();
    fixture.destroy();
    wanted.set(ORG, { name: 'shop', place: 'sin', type: null });
    await show();
    expect(screen.input('order-name').value).toBe('shop');
    expect(screen.choice('Singapore').checked).toBe(true);
    expect(screen.button('Choose a model')).toMatchObject({ disabled: true });
  });

  it('says why nothing is on sale, and lets the key be changed or forgotten', async () => {
    routes[OFFERED] = () => problem('provider_key_unknown');
    routes[`POST ${PROVIDERS}/${PROVIDER.id}/remove`] = () => new Response(null, { status: 204 });
    await show();
    expect(screen.words()).toContain('Hetzner does not know this key.');
    await screen.press('Change the key');
    expect(screen.words()).toContain('It takes the place of the key that ends in x7Kd.');
    expect(screen.words()).toContain('the servers you ordered stay at Hetzner');
    await screen.press('Cancel');
    expect(screen.words()).toContain('Hetzner does not know this key.');
    await screen.press('Change the key');
    await screen.press('Disconnect Hetzner');
    expect(sent().map(({ path }) => path)).toEqual([`${PROVIDERS}/${PROVIDER.id}/remove`]);
    expect(screen.button('Connect Hetzner to order it')).toBeDefined();
    expect(screen.button('Disconnect Hetzner')).toBeUndefined();
  });

  it('asks again when the control plane does not answer', async () => {
    routes[`GET ${PROVIDERS}`] = () => json({}, 503);
    await show();
    expect(screen.words()).toContain('The service is temporarily unavailable.');
    routes[`GET ${PROVIDERS}`] = () => json({ items: [PROVIDER] });
    await screen.press('Try again');
    expect(screen.button('Order at €8.99 a month')).toBeDefined();
  });
});
