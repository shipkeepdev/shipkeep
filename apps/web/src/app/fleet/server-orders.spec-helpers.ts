import type { Pairing, PairingServer } from './fleet-api';
import type { ServerOffer, ServerOffers, ServerOrder, ServerProvider } from './server-orders-api';
import { PRICES_READ } from './server-shops';

export const PROVIDER: ServerProvider = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
  provider: 'hetzner',
  keyHint: 'x7Kd',
  triedAt: '2026-12-25T09:00:00Z',
  createdAt: '2026-12-25T09:00:00Z',
};

export const ORDER: ServerOrder = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000d1',
  provider: 'hetzner',
  name: 'web-1',
  type: 'cx33',
  place: 'nbg1',
  city: 'Nuremberg',
  currency: 'EUR',
  monthly: { net: 899, gross: 1070 },
  state: 'created',
  refusal: null,
  address: '203.0.113.24',
  pairingId: '0190f5a8-7b1c-7e2d-8f3a-0000000000e1',
  nodeId: null,
  deletion: null,
  deletionRefusal: null,
  createdAt: '2026-12-25T09:00:00Z',
};

/** The server of the order, accepted by its address. */
export const ACCEPTED: PairingServer = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000c1',
  state: 'confirmed',
  sourceAddress: '203.0.113.24',
  facts: {
    hostname: 'web-1',
    system: 'Ubuntu 24.04.4 LTS',
    architecture: 'x86_64',
    processors: 4,
    memoryBytes: 8 * 2 ** 30,
    diskFreeBytes: 74 * 2 ** 30,
    diskTotalBytes: 76 * 2 ** 30,
  },
  suggestedName: 'web-1',
  suggestedPublicAddress: '203.0.113.24',
  name: 'web-1',
  publicAddress: '203.0.113.24',
  presentedAt: '2026-12-25T09:01:00Z',
  step: null,
  stopped: false,
  nodeId: null,
};

export function pairingOf(over: Partial<Pairing> = {}): Pairing {
  return {
    id: '0190f5a8-7b1c-7e2d-8f3a-0000000000e1',
    state: 'open',
    expiresAt: '2026-12-25T10:00:00Z',
    attemptsLeft: 5,
    servers: [],
    ...over,
  };
}

export function offerOf(type: string, net: number, over: Partial<ServerOffer> = {}): ServerOffer {
  return {
    type,
    place: 'nbg1',
    processors: 2,
    dedicated: false,
    architecture: 'x86',
    memoryGb: 4,
    diskGb: 40,
    monthly: { net, gross: net },
    available: true,
    ...over,
  };
}

const [arm, large] = [{ architecture: 'arm' as const }, { processors: 4, memoryGb: 8, diskGb: 80 }];

export const OFFERS: ServerOffers = {
  currency: 'EUR',
  places: [
    { id: 'nbg1', city: 'Nuremberg', country: 'DE' },
    { id: 'sin', city: 'Singapore', country: 'SG' },
    { id: 'nil', city: 'Nowhere', country: 'XX' },
  ],
  offers: [
    offerOf('cx23', 599, { available: false }),
    offerOf('cax11', 649, arm),
    offerOf('cx33', 899, { ...large, monthly: { net: 899, gross: 1070 } }),
    offerOf('cax21', 1099, { ...large, ...arm }),
    offerOf('cpx22', 1999),
    offerOf('cpx32', 3599, large),
    offerOf('ccx13', 4249, { dedicated: true, processors: 1, memoryGb: 8 }),
    offerOf('cpx42', 6999, { processors: 8, memoryGb: 16 }),
    offerOf('cpx22', 2399, { place: 'sin' }),
    offerOf('cx33', 1299, { ...large, place: 'sin' }),
  ],
  publicKeys: [{ id: 7, name: 'Laptop' }],
};

/** The day the price lists were read, as the page writes it wherever the test runs. */
export const readOn = (): string =>
  new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }).format(new Date(PRICES_READ));
