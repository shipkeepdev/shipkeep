import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { IDENTITY_FETCH } from '../identity/identity-api';
import { ShellContext } from '../shell/shell-context';

import type { Pairing } from './fleet-api';
import {
  fakeApi,
  type FakeRoutes,
  json,
  Screen,
  type SentRequest,
} from './fleet-page.spec-helpers';
import { OrderedServer } from './ordered-server';
import type { ServerOrder } from './server-orders-api';
import { ACCEPTED, ORDER, pairingOf } from './server-orders.spec-helpers';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const BASE = `/api/v1/organizations/${ORG}`;

describe('following a server that was ordered', () => {
  let fixture: ComponentFixture<OrderedServer>;
  let screen: Screen;
  let order: ServerOrder;
  let pairing: Pairing | null;
  let routes: FakeRoutes;
  let requests: SentRequest[];
  let events: unknown[];
  let role: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    order = ORDER;
    pairing = pairingOf();
    requests = [];
    events = [];
    role = 'owner';
    routes = {
      [`GET ${BASE}/server-orders`]: () => json({ items: [{ ...ORDER, id: 'another' }, order] }),
      [`GET ${BASE}/server-pairings/${ORDER.pairingId ?? ''}`]: () =>
        pairing ? json(pairing) : json({}, 404),
      [`POST ${BASE}/nodes/${NODE}/reachability`]: () =>
        json({ state: 'reached', reason: null, addresses: [] }),
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function show(): Promise<void> {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: ShellContext, useValue: { roleIn: () => role } },
        { provide: IDENTITY_FETCH, useValue: fakeApi(routes, requests) },
      ],
    });
    fixture = TestBed.createComponent(OrderedServer);
    fixture.componentRef.setInput('organizationId', ORG);
    fixture.componentRef.setInput('orderId', ORDER.id);
    const { closed, joined, retried, byHand, code } = fixture.componentInstance;
    closed.subscribe(() => events.push('closed'));
    joined.subscribe(() => events.push('joined'));
    retried.subscribe((wanted) => events.push(wanted));
    byHand.subscribe(() => events.push('by hand'));
    code.subscribe((id) => events.push(id));
    screen = new Screen(fixture);
    fixture.detectChanges();
    await screen.settle();
  }
  /** What the card learns the next time it asks. */
  async function later(): Promise<void> {
    vi.advanceTimersByTime(2500);
    await screen.settle();
  }
  const title = () => screen.element.querySelector('h2')?.textContent.trim();
  const asked = () => requests.length;

  it('goes from the order to a server that is ready, without a code', async () => {
    order = { ...ORDER, state: 'sending', address: null };
    await show();
    expect(title()).toBe('Installing web-1');
    expect(screen.words()).toContain('Waiting for the answer of Hetzner');
    order = ORDER;
    await later();
    expect(screen.words()).toContain('203.0.113.24');
    expect(screen.words()).toContain('It starts, then calls Shipkeep by itself.');
    expect(screen.words()).toContain('You can close this page');
    pairing = pairingOf({ state: 'confirmed', servers: [{ ...ACCEPTED, step: 'docker' }] });
    await later();
    expect(screen.words()).toContain('It is the one you ordered: no code to type.');
    pairing = pairingOf({ state: 'confirmed', servers: [{ ...ACCEPTED, nodeId: NODE }] });
    await later();
    expect(title()).toBe('web-1 is ready');
    expect(screen.words()).toContain('Reached from the internet, on ports 80 and 443');
    expect(events).toEqual(['joined']);
    expect(screen.button('Deploy an application')).toBeDefined();
    // Nothing is asked once it is settled.
    const before = asked();
    await later();
    expect(asked()).toBe(before);
    await screen.press('Add another server');
    expect(events.at(-1)).toBeNull();
  });

  it('offers another model only where this one is sold out', async () => {
    order = { ...ORDER, state: 'refused', refusal: 'provider_sold_out' };
    await show();
    expect(screen.buttons()).toEqual(['', 'Choose another model', 'Try again']);
    await screen.press('Choose another model');
    await screen.press('Try again');
    expect(events).toEqual([
      { name: 'web-1', place: 'nbg1', type: null },
      { name: 'web-1', place: 'nbg1', type: 'cx33' },
    ]);
    fixture.destroy();
    TestBed.resetTestingModule();
    order = { ...ORDER, state: 'refused', refusal: 'provider_limit_reached' };
    await show();
    expect(screen.buttons()).toEqual(['', 'Try again', 'Open the Hetzner console']);
    expect(screen.button('Open the Hetzner console')?.getAttribute('rel')).toBe(
      'noopener noreferrer',
    );
  });

  it('asks for the code of a server that comes from another address', async () => {
    pairing = pairingOf({ servers: [{ ...ACCEPTED, state: 'waiting' }] });
    await show();
    await screen.press('Type its code');
    expect(events).toEqual([ORDER.pairingId]);
  });

  it('does not promise an installation that stopped, and still follows it', async () => {
    pairing = pairingOf({
      state: 'confirmed',
      servers: [{ ...ACCEPTED, step: 'caddy', stopped: true }],
    });
    await show();
    expect(screen.words()).toContain('The installation stopped at Caddy');
    expect(screen.words()).toContain('/var/log/cloud-init-output.log');
    expect(screen.words()).not.toContain('You can close this page');
    await screen.press('Connect it by hand');
    expect(events).toEqual(['by hand']);
    pairing = pairingOf({ state: 'confirmed', servers: [{ ...ACCEPTED, step: 'caddy' }] });
    await later();
    expect(screen.words()).toContain('You can close this page');
  });

  it('says that a server left alone for an hour is there, and billed', async () => {
    pairing = null;
    await show();
    expect(screen.words()).toContain('It did not present itself within the hour');
    expect(screen.words()).toContain('It exists at Hetzner, which bills it.');
    expect(screen.buttons()).toEqual(['', 'Connect it by hand', 'Delete it at Hetzner']);
    fixture.destroy();
    TestBed.resetTestingModule();
    role = 'admin';
    await show();
    expect(screen.buttons()).toEqual(['', 'Connect it by hand']);
    expect(screen.words()).toContain('Only an owner of the organization can delete it at Hetzner.');
  });

  describe('deleting it at its provider', () => {
    const DELETE = `POST ${BASE}/server-orders/${ORDER.id}/delete-server`;
    const sent = () =>
      requests.filter(({ method, path }) => method === 'POST' && !path.endsWith('/reachability'));

    beforeEach(() => {
      pairing = null;
      routes[`POST ${BASE}/confirmations`] = () => json({ id: 'c1', token: 'once' }, 201);
      routes[DELETE] = () => {
        order = { ...order, deletion: 'sending' };
        return json(order);
      };
    });
    async function confirm(name = 'web-1'): Promise<void> {
      await screen.press('Delete it at Hetzner');
      screen.fill('confirm-name', name);
      await screen.press('Delete the server');
    }

    it('takes its name, then follows it until the provider answers', async () => {
      await show();
      await confirm('web-2');
      expect(sent()).toEqual([]);
      await screen.press('Keep it');
      expect(screen.element.querySelector('#confirm-name')).toBeNull();
      await confirm();
      expect(sent().map(({ body }) => body)).toEqual([
        { action: 'provider_server.delete', target: ORDER.id, name: 'web-1' },
        { confirmation: 'once' },
      ]);
      expect(title()).toBe('Deleting web-1');
      order = { ...order, deletion: 'done' };
      await later();
      expect(title()).toBe('web-1 is deleted');
      expect(screen.words()).toContain('it costs nothing any more');
      const before = asked();
      await later();
      expect(asked()).toBe(before);
    });

    it('says why it was refused, and lets it be asked again', async () => {
      await show();
      routes[DELETE] = () =>
        json({ status: 409, code: 'provider_not_connected', title: 'Refused' }, 409);
      await confirm();
      expect(screen.words()).toContain('Hetzner is not connected any more.');
      expect(title()).toBe('Installing web-1');
      // Then the provider itself, which protects it.
      routes[DELETE] = () => {
        order = { ...order, deletion: 'refused', deletionRefusal: 'provider_protected' };
        return json(order);
      };
      await screen.press('Delete the server');
      expect(title()).toBe('web-1 was not deleted');
      expect(screen.buttons()).toEqual(['', 'Try again', 'Open the Hetzner console']);
      await screen.press('Try again');
      expect(screen.element.querySelector('#confirm-name')).not.toBeNull();
    });

    it('follows the deletion that somebody else asked', async () => {
      await show();
      routes[DELETE] = () => {
        order = { ...order, deletion: 'done' };
        return json({ status: 409, code: 'provider_server_deleted', title: 'Refused' }, 409);
      };
      await confirm();
      await later();
      expect(title()).toBe('web-1 is deleted');
    });

    it('is offered for one that left Shipkeep, never for one that is still there', async () => {
      order = { ...ORDER, nodeId: NODE };
      await show();
      expect(title()).toBe('web-1 is ready');
      expect(screen.button('Delete it at Hetzner')).toBeUndefined();
      fixture.destroy();
      TestBed.resetTestingModule();
      routes[`POST ${BASE}/nodes/${NODE}/reachability`] = () => json({}, 404);
      await show();
      expect(title()).toBe('web-1 left Shipkeep');
      expect(screen.words()).toContain('€8.99 a month');
      expect(screen.button('Delete it at Hetzner')).toBeDefined();
    });

    it('takes the question back when the server joins meanwhile', async () => {
      pairing = pairingOf({
        state: 'confirmed',
        servers: [{ ...ACCEPTED, step: 'caddy', stopped: true }],
      });
      await show();
      await screen.press('Delete it at Hetzner');
      pairing = pairingOf({ state: 'confirmed', servers: [{ ...ACCEPTED, nodeId: NODE }] });
      await later();
      expect(title()).toBe('web-1 is ready');
      expect(screen.element.querySelector('#confirm-name')).toBeNull();
    });
  });

  it('closes when the order is not of this organization, and keeps asking a panel that is down', async () => {
    routes[`GET ${BASE}/server-orders`] = () => json({}, 503);
    await show();
    expect(screen.words()).toContain('Loading…');
    await later();
    expect(screen.words()).toContain('The control plane does not answer. This page keeps asking.');
    routes[`GET ${BASE}/server-orders`] = () => json({ items: [] });
    await later();
    expect(events).toEqual(['closed']);
  });
});
