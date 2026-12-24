/**
 * What a provider sells, as an owner reads it before ordering (ADR 0044). Prices, places and types
 * are always the provider's own, read when the page opens.
 */

/** What a month costs at most, in hundredths of the currency, without and with tax. */
export interface MonthlyPrice {
  readonly net: number;
  readonly gross: number;
}

export interface Place {
  /** The provider's name for it, sent back in an order. */
  readonly id: string;
  readonly city: string;
  /** ISO 3166-1 alpha-2. */
  readonly country: string;
}

export interface ServerOffer {
  /** The provider's name for the type, sent back in an order. */
  readonly type: string;
  readonly place: string;
  readonly processors: number;
  /** Processors of its own, not shared with other customers. */
  readonly dedicated: boolean;
  readonly architecture: 'x86' | 'arm';
  readonly memoryGb: number;
  readonly diskGb: number;
  /** With its public IPv4 address. */
  readonly monthly: MonthlyPrice;
  /** False when the place has none left for the moment. */
  readonly available: boolean;
}

export interface Catalogue {
  /** ISO 4217. */
  readonly currency: string;
  readonly places: readonly Place[];
  readonly offers: readonly ServerOffer[];
}

/**
 * The smallest server worth ordering. Below it the system, the agent and Caddy leave nothing to an
 * application, and the builds' own 10 GiB and 5 more to spare do not fit on the disk.
 */
const LEAST_MEMORY_GB = 2;
const LEAST_DISK_GB = 20;

export function runsShipkeep(size: Pick<ServerOffer, 'memoryGb' | 'diskGb'>): boolean {
  return size.memoryGb >= LEAST_MEMORY_GB && size.diskGb >= LEAST_DISK_GB;
}

const DECIMAL = /^(\d{1,9})(?:\.(\d{1,20}))?$/;
const PLACES = 20;

/**
 * The sum of prices written as decimal text, in hundredths. Computed exactly, then rounded up: the
 * page never announces less than what is paid. Undefined when one of them is not a price.
 */
export function hundredths(prices: readonly unknown[]): number | undefined {
  let sum = 0n;
  for (const price of prices) {
    const read = typeof price === 'string' ? DECIMAL.exec(price) : null;
    if (!read) return undefined;
    const [, whole = '', rest = ''] = read;
    sum += BigInt(whole + rest.padEnd(PLACES, '0'));
  }
  const unit = 10n ** BigInt(PLACES - 2);
  return Number((sum + unit - 1n) / unit);
}

/** The offer an owner chose, if the provider still sells it there. */
export function offerOf(
  catalogue: Catalogue,
  type: string,
  place: string,
): ServerOffer | undefined {
  return catalogue.offers.find((offer) => offer.type === type && offer.place === place);
}

/** Whether a price went up since an owner confirmed it, with or without tax. */
export function dearer(now: MonthlyPrice, confirmed: MonthlyPrice): boolean {
  return now.net > confirmed.net || now.gross > confirmed.gross;
}
