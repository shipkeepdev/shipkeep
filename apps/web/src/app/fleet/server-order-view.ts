import type { I18n } from '../ui/i18n';

import type { NodeReachability, Pairing } from './fleet-api';
import { say } from './said';
import { modelName } from './server-offers';
import type { ServerOrder } from './server-orders-api';
import { installationRows, type PairingRow, pairingView, reachRow } from './server-pairing-view';
import type { Text } from './server-view';

/** Where the log of a first boot is, on a server that a script installs (cloud-init). */
export const FIRST_BOOT_LOG = '/var/log/cloud-init-output.log';

/**
 * What the refusals of a provider say here, by their code. Those of an order are about a server that
 * was not created, those of a deletion about one that is still there.
 */
const REFUSED: Readonly<Partial<Record<string, string>>> = {
  provider_key_unknown:
    'Hetzner does not know this key. Create another one in its console, then connect it.',
  provider_key_reads_only: 'This key only reads. Create one with the Read & Write permission.',
  provider_limit_reached:
    'Your Hetzner account cannot have more servers. Ask for a higher limit in its console.',
  provider_sold_out: 'It has no {model} left in {place} for now.',
  provider_name_taken: 'Your Hetzner project already has a server named {name}.',
  provider_busy: 'Hetzner cannot take the request now. Try again in a moment.',
  provider_not_created: 'Its answer was lost, and no server came of it.',
  server_price_changed: 'The price went up while this page was open. Here is the new one.',
  server_order_in_progress:
    'Another order still waits for the answer of Hetzner. Try again in a moment.',
  server_installer_unavailable:
    'This panel cannot install a server by itself: it needs an address in HTTPS and a published version.',
};

export function refusedText(code: string | null, values: Text['values'] = {}): Text | null {
  const t = REFUSED[code ?? ''];
  return t ? { t, values } : null;
}

/** Why no server came of an order. */
function refusedOrder({ refusal, name, type }: ServerOrder, place: string): Text {
  return (
    refusedText(refusal, { model: modelName(type), place, name }) ?? {
      t: 'Hetzner refused the request without saying why.',
    }
  );
}

/** What an order bought, in a few words. */
export function boughtText(
  i18n: I18n,
  { type, currency, monthly }: ServerOrder,
  place: string,
): Text {
  return {
    t: '{model} in {place}, {price} a month',
    values: { model: modelName(type), place, price: i18n.money(monthly.net, currency) },
  };
}

/**
 * - `sending`: the answer of the provider is not known;
 * - `refused`, `lost`: no server, or nobody can tell;
 * - `waiting`, `installing`: it exists, and has its hour to be installed;
 * - `stopped`: its script gave up, and nobody is there to run it again;
 * - `late`: it exists, and nothing installs it any more;
 * - `joined`.
 */
export type OrderStage =
  'sending' | 'refused' | 'lost' | 'waiting' | 'installing' | 'stopped' | 'late' | 'joined';

export interface OrderView {
  readonly stage: OrderStage;
  readonly title: Text;
  readonly rows: readonly PairingRow[];
  readonly nodeId: string | null;
  /** One presented itself that the order does not recognize: its code tells whose it is. */
  readonly stranger: boolean;
  /** Another model would do, where this one is sold out. */
  readonly soldOut: boolean;
}

export interface OrderFacts {
  readonly order: ServerOrder;
  /** Null once it was deleted, some time after its hour; undefined until it is read. */
  readonly pairing: Pairing | null | undefined;
  readonly reach: NodeReachability | null | undefined;
  /** The name of its place. */
  readonly place: string;
}

const PRESENTS = 'It presents itself from this address';
const LATER: readonly PairingRow[] = [
  { state: 'todo', text: { t: PRESENTS } },
  { state: 'todo', text: { t: 'Shipkeep is installed on it' } },
];

/** An order, from the money it spends to the server that is ready (ADR 0044). */
export function orderView(i18n: I18n, { order, pairing, reach, place }: OrderFacts): OrderView {
  const { name } = order;
  const installing: Text = { t: 'Installing {name}', values: { name } };
  const view = { title: installing, nodeId: null, stranger: false, soldOut: false };
  if (order.state === 'refused')
    return {
      ...view,
      stage: 'refused',
      soldOut: order.refusal === 'provider_sold_out',
      title: { t: 'Add a server' },
      rows: [
        {
          state: 'stopped',
          text: { t: 'Hetzner did not create the server' },
          detail: {
            t: '{reason} Nothing was ordered, nor billed.',
            values: { reason: say(i18n, refusedOrder(order, place)) },
          },
        },
      ],
    };
  if (order.state === 'unknown')
    return {
      ...view,
      stage: 'lost',
      rows: [
        {
          state: 'stopped',
          text: { t: 'Hetzner never answered this order' },
          detail: {
            t: 'Look in its console whether {name} is there, since it would be billed. The key that could tell is no longer connected here.',
            values: { name },
          },
        },
      ],
    };
  if (order.state === 'sending')
    return {
      ...view,
      stage: 'sending',
      rows: [
        {
          state: 'now',
          text: { t: 'Waiting for the answer of Hetzner' },
          detail: {
            t: 'It is slow to come. Shipkeep looks for the server, and never orders it twice.',
          },
        },
        { state: 'todo', text: { t: 'Server created' } },
        ...LATER,
      ],
    };

  const created: readonly PairingRow[] = [
    { state: 'done', text: { t: 'Ordered at Hetzner' }, detail: boughtText(i18n, order, place) },
    {
      state: 'done',
      text: { t: 'Server created' },
      ...(order.address ? { code: order.address } : {}),
    },
  ];
  const { stage, waiting, accepted } = pairingView(pairing ?? null);
  const presented: PairingRow = {
    state: 'done',
    text: { t: 'It presented itself from this address' },
    detail: { t: 'It is the one you ordered: no code to type.' },
  };
  const nodeId = order.nodeId ?? accepted?.nodeId ?? null;
  if (nodeId)
    return {
      ...view,
      stage: 'joined',
      nodeId,
      title: {
        t:
          reach?.state === 'closed' ? '{name} is ready, but closed to visitors' : '{name} is ready',
        values: { name },
      },
      rows: [
        ...created,
        { state: 'done', text: { t: 'Agent connected' } },
        reachRow(reach, order.address),
      ],
    };
  if (pairing === null || stage === 'over')
    return { ...view, stage: 'late', rows: [...created, lateRow(pairing ?? null)] };
  if (accepted)
    return {
      ...view,
      stage: accepted.stopped ? 'stopped' : 'installing',
      rows: [...created, presented, ...installationRows(accepted, FIRST_BOOT_LOG).slice(1)],
    };
  return {
    ...view,
    stage: 'waiting',
    stranger: waiting.length > 0,
    rows: [
      ...created,
      {
        state: 'now',
        text: { t: PRESENTS },
        detail: waiting.length
          ? {
              t: 'A server answered from another address. If it is yours, type the code it shows.',
            }
          : { t: 'It starts, then calls Shipkeep by itself. There is nothing to do.' },
      },
      LATER[1],
    ],
  };
}

function lateRow(pairing: Pairing | null): PairingRow {
  const began = pairing?.servers.some(({ step }) => step !== null) ?? false;
  const refused = pairing?.state === 'ended';
  return {
    state: 'stopped',
    text: {
      t: refused
        ? 'It was refused before it was installed'
        : began
          ? 'Its installation did not finish within the hour'
          : 'It did not present itself within the hour',
    },
    detail: refused
      ? { t: 'It exists at Hetzner, which bills it.' }
      : { t: 'It exists at Hetzner, which bills it. Its log says what happened:' },
    ...(refused ? {} : { code: FIRST_BOOT_LOG }),
  };
}
