import { isIPv4, isIPv6 } from 'node:net';

import {
  type Catalogue,
  hundredths,
  type MonthlyPrice,
  type Place,
  runsShipkeep,
  type ServerOffer,
} from './server-offer';

/** The label an ordered server carries: how the control plane finds it when an answer is lost. */
export const ORDER_LABEL = 'shipkeep-order';

/** A name that goes into a request or a page: what Hetzner uses for its types and its places. */
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CURRENCY = /^[A-Z]{3}$/;
const COUNTRY = /^[A-Z]{2}$/;

/** A public key kept at the provider, by its identifier there. */
export interface ProviderPublicKey {
  readonly id: number;
  readonly name: string;
}

export interface OrderedServer {
  /** Its identifier at the provider. */
  readonly id: number;
  /** The order it carries as a label, if it carries one. */
  readonly orderId: string | null;
  /** Its public IPv4 address, as the provider gives it. Null without one. */
  readonly address: string | null;
  /** The IPv6 network that is its own, as the provider gives it. Null without one. */
  readonly network: string | null;
}

/** What a page of a list holds, and the number of the next one. */
export interface ListPage {
  readonly items: readonly unknown[];
  readonly next: number | null;
}

/** One page of the list `key` of an answer, or undefined when it is not one. */
export function listPageOf(raw: unknown, key: string): ListPage | undefined {
  const answer = record(raw);
  const items = answer?.[key];
  if (!Array.isArray(items)) return undefined;
  const next = record(record(answer?.['meta'])?.['pagination'])?.['next_page'];
  return { items: items as unknown[], next: identifier(next) ?? null };
}

/**
 * What can be ordered, cheapest first. A type is left out where it is on its way out, where it has
 * no price, or when it is too small. One the place has none left of stays, as unavailable.
 */
export function catalogueOf(
  locations: readonly unknown[],
  types: readonly unknown[],
  rawPricing: unknown,
): Catalogue | undefined {
  const pricing = record(record(rawPricing)?.['pricing']);
  const currency = pricing?.['currency'];
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) return undefined;
  const addresses = addressPrices(pricing?.['primary_ips']);
  const places = locations.flatMap((raw) => placeOf(raw) ?? []);
  const known = new Set(places.map((place) => place.id));
  const offers = types
    .flatMap((raw) => offersOf(raw, addresses))
    .filter((offer) => known.has(offer.place) && runsShipkeep(offer))
    .sort((a, b) => a.monthly.net - b.monthly.net || a.type.localeCompare(b.type));
  return { currency, places: places.filter(({ id }) => sells(offers, id)), offers };
}

/** The server of an answer about one server, or undefined when it is not one. */
export function serverOf(raw: unknown): OrderedServer | undefined {
  // Only these are read: the answer to an order also holds a root password when no key was given.
  const server = record(record(raw)?.['server']);
  return server && orderedServerOf(server);
}

/** A server of a list, or undefined when it is not one. */
export function orderedServerOf(raw: unknown): OrderedServer | undefined {
  const server = record(raw);
  const id = identifier(server?.['id']);
  if (id === undefined) return undefined;
  const order = record(server?.['labels'])?.[ORDER_LABEL];
  const net = record(server?.['public_net']);
  const address = record(net?.['ipv4'])?.['ip'];
  const network = record(net?.['ipv6'])?.['ip'];
  return {
    id,
    orderId: typeof order === 'string' ? order : null,
    address: typeof address === 'string' && isIPv4(address) ? address : null,
    network: typeof network === 'string' && isNetwork(network) ? network : null,
  };
}

export function publicKeyOf(raw: unknown): ProviderPublicKey | undefined {
  const key = record(raw);
  const id = identifier(key?.['id']);
  const name = key?.['name'];
  if (id === undefined || typeof name !== 'string' || name === '') return undefined;
  return { id, name: name.slice(0, 100) };
}

/** Why Hetzner refused, by the code of its answer. Its text is never kept. */
export function errorCodeOf(raw: unknown): string | undefined {
  const code = record(record(raw)?.['error'])?.['code'];
  return typeof code === 'string' ? code : undefined;
}

function placeOf(raw: unknown): Place | undefined {
  const location = record(raw);
  const id = location?.['name'];
  const city = location?.['city'];
  const country = location?.['country'];
  if (
    !isName(id) ||
    typeof city !== 'string' ||
    city === '' ||
    typeof country !== 'string' ||
    !COUNTRY.test(country)
  )
    return undefined;
  return { id, city: city.slice(0, 60), country };
}

/** The price of a public IPv4 address, as text, by place. */
function addressPrices(raw: unknown): ReadonlyMap<string, RawPrice> {
  const ipv4 = list(raw)
    .map(record)
    .find((one) => one?.['type'] === 'ipv4');
  return monthlyPrices(ipv4?.['prices']);
}

interface RawPrice {
  readonly net: unknown;
  readonly gross: unknown;
}

function monthlyPrices(raw: unknown): ReadonlyMap<string, RawPrice> {
  const prices = new Map<string, RawPrice>();
  for (const entry of list(raw)) {
    const price = record(entry);
    const place = price?.['location'];
    const monthly = record(price?.['price_monthly']);
    if (isName(place) && monthly)
      prices.set(place, { net: monthly['net'], gross: monthly['gross'] });
  }
  return prices;
}

/** A type, once for each place that sells it. */
function offersOf(raw: unknown, addresses: ReadonlyMap<string, RawPrice>): ServerOffer[] {
  const type = record(raw);
  const name = type?.['name'];
  const processors = type?.['cores'];
  const memoryGb = type?.['memory'];
  const diskGb = type?.['disk'];
  const architecture = type?.['architecture'];
  if (
    !isName(name) ||
    !isSize(processors) ||
    !isSize(memoryGb) ||
    !isSize(diskGb) ||
    (architecture !== 'x86' && architecture !== 'arm')
  )
    return [];
  const prices = monthlyPrices(type?.['prices']);
  return list(type?.['locations']).flatMap((entry) => {
    const location = record(entry);
    const place = location?.['name'];
    if (!isName(place) || location?.['deprecation'] !== null) return [];
    const monthly = withAddress(prices.get(place), addresses.get(place));
    if (!monthly) return [];
    return {
      type: name,
      place,
      processors,
      dedicated: type?.['cpu_type'] === 'dedicated',
      architecture,
      memoryGb,
      diskGb,
      monthly,
      available: location['available'] === true,
    };
  });
}

/** Undefined when either price is missing: an order never goes with a price that is not whole. */
function withAddress(server?: RawPrice, address?: RawPrice): MonthlyPrice | undefined {
  if (!server || !address) return undefined;
  const net = hundredths([server.net, address.net]);
  const gross = hundredths([server.gross, address.gross]);
  return net === undefined || gross === undefined ? undefined : { net, gross };
}

function sells(offers: readonly ServerOffer[], place: string): boolean {
  return offers.some((offer) => offer.place === place);
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 63 && NAME.test(value);
}

function isNetwork(value: string): boolean {
  const [address, prefix] = value.split('/');
  return isIPv6(address) && prefix === '64';
}

function isSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function identifier(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
