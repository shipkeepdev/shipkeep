import { TestBed } from '@angular/core/testing';

import { I18n } from '../ui/i18n';

import { say } from './said';
import { FIRST_BOOT_LOG, openOrder, type OrderFacts, orderView } from './server-order-view';
import { ACCEPTED, ORDER, pairingOf } from './server-orders.spec-helpers';

describe('the card that follows an order', () => {
  let i18n: I18n;
  beforeEach(() => {
    i18n = TestBed.inject(I18n);
  });

  function shown(order: Partial<OrderFacts['order']>, facts: Partial<OrderFacts> = {}) {
    const view = orderView(i18n, {
      order: { ...ORDER, ...order },
      pairing: pairingOf(),
      reach: undefined,
      gone: false,
      place: 'Nuremberg',
      ...facts,
    });
    return {
      ...view,
      title: say(i18n, view.title),
      rows: view.rows.map(({ state, text, detail, code }) =>
        [state, say(i18n, text), detail && say(i18n, detail), code].filter(Boolean).join(' | '),
      ),
    };
  }
  const CREATED = [
    'done | Ordered at Hetzner | CX33 in Nuremberg, €8.99 a month',
    'done | Server created | 203.0.113.24',
  ];
  const PRESENTED =
    'done | It presented itself from this address | It is the one you ordered: no code to type.';

  it('says that the answer is late, and that nothing is bought twice', () => {
    const { stage, title, rows } = shown({ state: 'sending', address: null });
    expect([stage, title]).toEqual(['sending', 'Installing web-1']);
    expect(rows[0]).toContain('now | Waiting for the answer of Hetzner');
    expect(rows[0]).toContain('never orders it twice');
  });

  it('says why no server was created, and whether another model would do', () => {
    const soldOut = shown({ state: 'refused', refusal: 'provider_sold_out' });
    expect([soldOut.stage, soldOut.soldOut, soldOut.title]).toEqual([
      'refused',
      true,
      'web-1 was not ordered',
    ]);
    expect(soldOut.rows).toEqual([
      'stopped | Hetzner did not create the server | It has no CX33 left in Nuremberg for now. Nothing was ordered, nor billed.',
    ]);
    const limit = shown({ state: 'refused', refusal: 'provider_limit_reached' });
    expect(limit.soldOut).toBe(false);
    expect(limit.rows[0]).toContain('cannot have more servers');
    // A code of a later version still says that nothing was bought.
    expect(shown({ state: 'refused', refusal: 'provider_new' }).rows[0]).toContain(
      'Hetzner refused the request without saying why. Nothing was ordered, nor billed.',
    );
  });

  it('sends the owner to the console when nobody can tell whether it was created', () => {
    const { stage, rows } = shown({ state: 'unknown', address: null });
    expect(stage).toBe('lost');
    expect(rows[0]).toContain('Look in its console whether web-1 is there');
  });

  it('waits for the server at its address, and only asks for a code from another one', () => {
    const waiting = shown({});
    expect([waiting.stage, waiting.stranger]).toEqual(['waiting', false]);
    expect(waiting.rows.slice(0, 2)).toEqual(CREATED);
    expect(waiting.rows[2]).toContain('now | It presents itself from this address');
    const elsewhere = shown(
      {},
      { pairing: pairingOf({ servers: [{ ...ACCEPTED, state: 'waiting' }] }) },
    );
    expect([elsewhere.stage, elsewhere.stranger]).toEqual(['waiting', true]);
    expect(elsewhere.rows[2]).toContain('type the code it shows');
  });

  it('follows its installation, and says where to read why it stopped', () => {
    const at = (step: 'docker' | 'caddy' | null, stopped = false) =>
      shown(
        {},
        { pairing: pairingOf({ state: 'confirmed', servers: [{ ...ACCEPTED, step, stopped }] }) },
      );
    expect(at(null)).toMatchObject({ stage: 'installing' });
    expect(at('caddy').rows.slice(0, 5)).toEqual([
      ...CREATED,
      PRESENTED,
      'done | Docker',
      'now | Caddy, which serves your sites over HTTPS',
    ]);
    const stopped = at('caddy', true);
    expect(stopped.stage).toBe('stopped');
    expect(stopped.rows[4]).toBe(
      `stopped | The installation stopped at Caddy | Its log says why: | ${FIRST_BOOT_LOG}`,
    );
  });

  it('says what its hour left: a server that exists, and costs', () => {
    const over = (pairing: OrderFacts['pairing']) => {
      const { stage, rows } = shown({}, { pairing });
      return [stage, rows.at(-1)];
    };
    const billed = `It exists at Hetzner, which bills it. Its log says what happened: | ${FIRST_BOOT_LOG}`;
    const silent = `stopped | It did not present itself within the hour | ${billed}`;
    // The pairing is deleted some time after its hour.
    expect(over(null)).toEqual(['late', silent]);
    expect(over(pairingOf({ state: 'expired' }))).toEqual(['late', silent]);
    expect(
      over(pairingOf({ state: 'expired', servers: [{ ...ACCEPTED, step: 'docker' }] })),
    ).toEqual(['late', `stopped | Its installation did not finish within the hour | ${billed}`]);
    expect(over(pairingOf({ state: 'ended' }))).toEqual([
      'late',
      'stopped | It was refused before it was installed | It exists at Hetzner, which bills it.',
    ]);
  });

  it('ends with a server that is ready, open to visitors or not', () => {
    const nodeId = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
    const ready = shown({ nodeId }, { pairing: undefined });
    expect([ready.stage, ready.title, ready.nodeId]).toEqual(['joined', 'web-1 is ready', nodeId]);
    expect(ready.rows.at(-1)).toBe('now | Checking that the internet reaches it');
    // Read from its pairing first: the order learns it a moment later.
    const joined = pairingOf({ state: 'confirmed', servers: [{ ...ACCEPTED, nodeId }] });
    expect(shown({}, { pairing: joined }).nodeId).toBe(nodeId);
    const closed = shown({ nodeId }, { reach: { state: 'closed', reason: null, addresses: [] } });
    expect(closed.title).toBe('web-1 is ready, but closed to visitors');
  });

  it('says that a server which left Shipkeep still costs', () => {
    const nodeId = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
    const { stage, title, rows } = shown({ nodeId }, { reach: null, gone: true });
    expect([stage, title]).toEqual(['apart', 'web-1 left Shipkeep']);
    expect(rows).toEqual([
      'warning | It is still at Hetzner | It goes on costing you €8.99 a month, until it is deleted there.',
    ]);
  });

  it('follows its deletion, and never calls it done when nobody can tell', () => {
    const at = (
      deletion: 'sending' | 'done' | 'refused',
      deletionRefusal: string | null = null,
    ) => {
      // A server that had joined: what was asked last is what matters.
      const nodeId = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
      const { stage, title, rows } = shown({ nodeId, deletion, deletionRefusal });
      return [stage, title, rows.join()];
    };
    expect(at('sending')).toEqual([
      'deleting',
      'Deleting web-1',
      'now | Waiting for Hetzner to delete it | Shipkeep asks again until it answers. You can close this page.',
    ]);
    expect(at('done').slice(0, 2)).toEqual(['deleted', 'web-1 is deleted']);
    const kept = at('refused', 'provider_protected');
    expect(kept.slice(0, 2)).toEqual(['kept', 'web-1 was not deleted']);
    expect(kept[2]).toContain('Hetzner did not delete it | This server is protected');
    const unseen = at('refused', 'provider_server_unseen');
    expect(unseen[1]).toBe('web-1 may still be at Hetzner');
    expect(unseen[2]).toContain('Nobody can tell whether Hetzner deleted it');
    expect(at('refused', 'provider_new')[2]).toContain('without saying why');
  });
});

describe('the orders that the list of servers does not show', () => {
  const now = Date.parse(ORDER.createdAt) + 60_000;
  const said = (order: Partial<typeof ORDER>, addresses: string[] = [], at = now) =>
    openOrder({ ...ORDER, ...order }, [{ id: 'listed', publicAddresses: addresses }], at);

  it('names those that cost, or may', () => {
    expect(said({ state: 'sending' })).toBe('Waiting for the answer of Hetzner');
    expect(said({})).toBe('Created, and not connected yet');
    expect(said({ deletion: 'sending', nodeId: 'n1' })).toBe('Waiting for Hetzner to delete it');
    expect(said({ deletion: 'refused', deletionRefusal: 'provider_protected' })).toBe(
      'Hetzner did not delete it',
    );
    expect(said({ state: 'unknown' })).toBe('Hetzner never answered this order');
  });

  it('leaves out those that are listed, gone, or that nothing here can change', () => {
    expect(said({ nodeId: 'n1' })).toBeNull();
    expect(said({}, ['203.0.113.24'])).toBeNull();
    const refused = { deletion: 'refused', deletionRefusal: 'provider_server_connected' } as const;
    expect(said({ ...refused, nodeId: 'listed' })).toBeNull();
    expect(said({ ...refused, nodeId: 'removed' })).toBe('Hetzner did not delete it');
    expect(said({ state: 'refused' })).toBeNull();
    expect(said({ deletion: 'done' })).toBeNull();
    expect(said({ deletion: 'refused', deletionRefusal: 'provider_unanswered' })).toBeNull();
    expect(said({ state: 'unknown' }, [], now + 24 * 60 * 60 * 1000)).toBeNull();
  });
});
