import type { Text } from './server-view';

/** A provider whose API takes no first-boot script: its owner orders there, then runs the command. */
export type GuidedHost = 'enzonic' | 'ishosting';
/** Where a server can be created. Shipkeep orders it at Hetzner by itself (ADR 0044). */
export type ServerHost = 'hetzner' | GuidedHost;

/** A server that a provider sells, as its price list describes it. */
export interface Plan {
  readonly id: string;
  readonly name: string;
  readonly processors: number;
  readonly architecture: 'x86' | 'arm';
  readonly memoryGb: number;
  readonly diskGb: number;
  /** Hundredths a month, before tax, without the IPv4 address. */
  readonly monthly: number;
  /** What the IPv4 address adds: 0 when it is included, null when only the order page says it. */
  readonly ipv4: number | null;
}

export interface Shop {
  readonly name: string;
  /** Their own file, unchanged, and the size it shows at. */
  readonly logo: { readonly file: string; readonly width: number; readonly height: number };
  readonly currency: string;
  readonly where: string;
  readonly plans: readonly Plan[];
}

/** What a sponsor takes off for the users of Shipkeep, as it told us. */
export interface Offer {
  readonly code: string;
  /** Taken off the server. Nothing says that it goes for the IPv4 address too. */
  readonly percent: number;
  readonly headline: Text;
  /** How long the lower price lasts. */
  readonly period: Text;
  readonly terms: Text;
}

/** A provider whose servers are bought on its own site. */
export interface GuidedShop extends Shop {
  /** Regions to choose from here; none when their page asks. */
  readonly places: readonly { readonly id: string; readonly name: string }[];
  readonly site: string;
  readonly order: (plan: string, place: string) => string;
  /** What to choose on the order page, for the server to run Shipkeep and be reached. */
  readonly options: readonly Text[];
  /** How to get into the server. */
  readonly enter: string;
  readonly offer: Offer;
}

/** What a person chose to buy, or bought before coming here (without a plan). */
export interface Purchase {
  readonly host: GuidedHost;
  readonly plan: string | null;
  readonly place: string;
}

/**
 * The day the price lists below were read. An installed version keeps its own: the page shows this
 * date, and what counts is the order page, or what Hetzner's API answers once it is connected.
 */
export const PRICES_READ = '2026-12-25T12:00:00Z';

/** An offer may end after a version is installed: the documentation says what each one offers now. */
export const OFFERS = 'https://docs.shipkeep.dev/guides/create-a-server-at-a-partner/';

type Row = readonly [
  id: string,
  name: string,
  processors: number,
  memoryGb: number,
  diskGb: number,
  monthly: number,
  ipv4: number | null,
];
const x86 = ([id, name, processors, memoryGb, diskGb, monthly, ipv4]: Row): Plan => ({
  id,
  name,
  processors,
  memoryGb,
  diskGb,
  monthly,
  ipv4,
  architecture: 'x86',
});

/** Read on https://www.hetzner.com/cloud: servers in Europe, their IPv4 address included. */
const HETZNER: Shop = {
  name: 'Hetzner',
  logo: { file: '/hosts/hetzner.svg', width: 131, height: 16 },
  currency: 'EUR',
  where: 'Europe, United States, Singapore',
  plans: [
    x86(['cx23', 'CX23', 2, 4, 40, 599, 0]),
    { ...x86(['cax11', 'CAX11', 2, 4, 40, 649, 0]), architecture: 'arm' },
    x86(['cx33', 'CX33', 4, 8, 80, 899, 0]),
    { ...x86(['cax21', 'CAX21', 4, 8, 80, 1099, 0]), architecture: 'arm' },
    x86(['cx43', 'CX43', 8, 16, 160, 1649, 0]),
    x86(['cx53', 'CX53', 16, 32, 320, 2999, 0]),
  ],
};

export const GUIDED: Readonly<Record<GuidedHost, GuidedShop>> = {
  /** Read on https://vps.enzonic.com/pricing: paid by the month. */
  enzonic: {
    name: 'Enzonic',
    logo: { file: '/hosts/enzonic.svg', width: 95, height: 30 },
    currency: 'USD',
    where: 'Europe, United States, Asia',
    plans: [
      x86(['76', 'VPS S', 1, 2, 30, 193, 100]),
      x86(['79', 'VPS M', 2, 4, 60, 387, 100]),
      x86(['82', 'VPS L', 4, 8, 120, 775, 100]),
      x86(['85', 'VPS XL', 6, 16, 200, 1531, 0]),
      x86(['90', 'VPS 2XL', 8, 24, 200, 2297, 0]),
    ],
    places: [
      { id: 'europe', name: 'Europe' },
      { id: 'united_states', name: 'United States' },
      { id: 'asia', name: 'Asia' },
    ],
    site: 'https://vps.enzonic.com/pricing',
    order: (plan, place) =>
      `https://vps.panel.enzonic.com/new?plan_id=${encodeURIComponent(plan)}&region=${encodeURIComponent(place)}`,
    options: [
      { t: 'Ubuntu 24.04 LTS' },
      { t: 'A dedicated IPv4 address: visitors cannot reach applications on the shared one' },
    ],
    enter: 'The Terminal tab of the server opens one in your browser.',
    offer: {
      code: 'SHIPKEEP40',
      percent: 40,
      headline: { t: '40% off for 6 months' },
      period: { t: 'With the code, the first 6 months' },
      terms: {
        t: 'On monthly plans, once per account. It does not combine with their other offers.',
      },
    },
  },
  /** Read on https://ishosting.com/en/vps: paid by the month. */
  ishosting: {
    name: 'is*hosting',
    logo: { file: '/hosts/ishosting.svg', width: 127, height: 26 },
    currency: 'USD',
    where: 'More than 40 locations',
    plans: [
      x86(['157', 'Start', 2, 2, 30, 1918, null]),
      x86(['158', 'Medium', 3, 4, 40, 3998, null]),
      x86(['159', 'Premium', 4, 8, 50, 6398, null]),
      x86(['160', 'Elite', 6, 16, 80, 9598, null]),
      x86(['201', 'Exclusive', 8, 32, 100, 14398, null]),
    ],
    places: [],
    site: 'https://ishosting.com/en/vps',
    order: (plan) => `https://ishosting.com/en/vps/${encodeURIComponent(plan)}_1m`,
    options: [
      { t: 'The location you want' },
      { t: 'Ubuntu 24.04, without a control panel' },
      { t: 'An IPv4 address: without one, visitors cannot reach your applications' },
    ],
    enter: 'Its address, its user and its password are in your client area.',
    offer: {
      code: 'SHIPKEEP20',
      percent: 20,
      headline: { t: '20% off your first server' },
      period: { t: 'With the code, the first month' },
      terms: { t: 'For new customers, on their first VPS order.' },
    },
  },
};
export const SHOPS: Readonly<Record<ServerHost, Shop>> = { hetzner: HETZNER, ...GUIDED };

export function isGuided(place: string): place is GuidedHost {
  return Object.hasOwn(GUIDED, place);
}
export function isHost(place: string): place is ServerHost {
  return Object.hasOwn(SHOPS, place);
}

/** What the server costs a month with the address it needs, as far as its price list says. */
export function total({ monthly, ipv4 }: Plan): number {
  return monthly + (ipv4 ?? 0);
}
/** The same with the code of the sponsor. */
export function reduced(plan: Plan, { percent }: Offer): number {
  return total(plan) - Math.round((plan.monthly * percent) / 100);
}
export function cheapest(plans: readonly Plan[]): number {
  return Math.min(...plans.map(total));
}
