// The WireGuard address plan (ADR 0033): a private IPv4 pool for the installation, a /24 of it per
// organization, given when its first server enrolls, and a host of that /24 per server.

/** The pool the maintainer chose: 256 organizations of up to 254 servers each. */
export const DEFAULT_WIREGUARD_POOL = '10.210.0.0/16';
/** The size of an organization's range. */
const RANGE_PREFIX = 24;

export interface WireGuardPool {
  /** The pool in canonical CIDR text. */
  readonly cidr: string;
  /** How many /24 ranges it holds. */
  readonly ranges: number;
}

/** The private IPv4 blocks a pool may sit in: RFC 1918, and the shared range of RFC 6598. */
const PRIVATE_BLOCKS: readonly (readonly [number, number])[] = [
  [ipv4('10.0.0.0') ?? 0, 8],
  [ipv4('172.16.0.0') ?? 0, 12],
  [ipv4('192.168.0.0') ?? 0, 16],
  [ipv4('100.64.0.0') ?? 0, 10],
];

/** An IPv4 address in dotted decimal without leading zeros, as a number, or undefined. */
function ipv4(text: string): number | undefined {
  const parts = text.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return undefined;
    const byte = Number(part);
    if (byte > 255) return undefined;
    value = value * 256 + byte;
  }
  return value;
}

function dotted(value: number): string {
  return [24, 16, 8, 0].map((shift) => String(Math.floor(value / 2 ** shift) % 256)).join('.');
}

/** An aligned IPv4 CIDR as its base and prefix, or undefined. */
function cidr(text: string): { base: number; prefix: number } | undefined {
  if (text.length > 18) return undefined;
  const [address, prefixText, extra] = text.split('/');
  if (address === undefined || prefixText === undefined || extra !== undefined) return undefined;
  if (!/^(0|[1-9][0-9]?)$/.test(prefixText)) return undefined;
  const prefix = Number(prefixText);
  const base = ipv4(address);
  if (base === undefined || prefix > 32) return undefined;
  // The host part is zero: one spelling per range.
  if (base % 2 ** (32 - prefix) !== 0) return undefined;
  return { base, prefix };
}

function within(base: number, prefix: number, block: readonly [number, number]): boolean {
  const [blockBase, blockPrefix] = block;
  return (
    prefix >= blockPrefix &&
    Math.floor(base / 2 ** (32 - blockPrefix)) === blockBase / 2 ** (32 - blockPrefix)
  );
}

/** The pool of `SHIPKEEP_WIREGUARD_POOL`: a private, aligned IPv4 CIDR of /8 to /24, or undefined. */
export function parseWireGuardPool(text: string): WireGuardPool | undefined {
  const parsed = cidr(text);
  if (!parsed || parsed.prefix < 8 || parsed.prefix > RANGE_PREFIX) return undefined;
  if (!PRIVATE_BLOCKS.some((block) => within(parsed.base, parsed.prefix, block))) return undefined;
  return {
    cidr: `${dotted(parsed.base)}/${String(parsed.prefix)}`,
    ranges: 2 ** (RANGE_PREFIX - parsed.prefix),
  };
}

/**
 * The lowest /24 of the pool that no organization has, or undefined when every one is taken.
 * `taken` holds the ranges already given, in canonical text; one outside the pool blocks nothing.
 */
export function nextWireGuardRange(
  pool: WireGuardPool,
  taken: readonly string[],
): string | undefined {
  const parsed = cidr(pool.cidr);
  if (!parsed) return undefined;
  const used = new Set(taken);
  for (let index = 0; index < pool.ranges; index++) {
    const range = `${dotted(parsed.base + index * 256)}/${String(RANGE_PREFIX)}`;
    if (!used.has(range)) return range;
  }
  return undefined;
}

/**
 * The lowest host of an organization's /24 (`.1` to `.254`) that no server has, or undefined when
 * all 254 are taken. Throws on a range that is not a /24: the store holds only those.
 */
export function nextWireGuardAddress(range: string, taken: readonly string[]): string | undefined {
  const parsed = cidr(range);
  if (!parsed || parsed.prefix !== RANGE_PREFIX) throw new Error('not a WireGuard range');
  const used = new Set(taken);
  for (let host = 1; host <= 254; host++) {
    const address = dotted(parsed.base + host);
    if (!used.has(address)) return address;
  }
  return undefined;
}

/** True when `address` is a host (`.1` to `.254`) of the /24 `range`, both in canonical text. */
export function wireGuardAddressInRange(address: string, range: string): boolean {
  const value = ipv4(address);
  const parsed = cidr(range);
  if (value === undefined || !parsed || parsed.prefix !== RANGE_PREFIX) return false;
  const host = value - parsed.base;
  return host >= 1 && host <= 254;
}

const BASE64_KEY = /^[A-Za-z0-9+/]{43}=$/;

/** True for a WireGuard public key: 32 bytes in canonical, padded base64 (44 characters). */
export function isWireGuardPublicKey(value: unknown): value is string {
  if (typeof value !== 'string' || !BASE64_KEY.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === 32 && bytes.toString('base64') === value;
}
