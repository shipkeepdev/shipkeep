// The WireGuard address plan (ADR 0033): a private IPv4 pool for the installation, a /24 of it per
// organization, given when its first server enrolls, and a host of that /24 per server. The
// container pool (ADR 0034) gives each server a /21, derived from that host.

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
  const parts = text.split('/');
  if (parts.length !== 2) return undefined;
  const [address = '', prefixText = ''] = parts;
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

/** The container pool the maintainer chose (ADR 0034): 256 blocks of a /21, apart from the mesh's. */
export const DEFAULT_CONTAINER_POOL = '10.216.0.0/13';
/** The sizes of the container pool and of a server's block, as the agent checks them (ADR 0034). */
const CONTAINER_POOL_PREFIX = 13;
const CONTAINER_BLOCK_PREFIX = 21;

/**
 * The pool of `SHIPKEEP_CONTAINER_POOL` in canonical text: a private, aligned IPv4 /13 that does
 * not overlap the WireGuard pool, or undefined. The agent refuses any other (ADR 0034).
 */
export function parseContainerPool(text: string, wireGuard: WireGuardPool): string | undefined {
  const parsed = cidr(text);
  const mesh = cidr(wireGuard.cidr);
  if (!parsed || !mesh || parsed.prefix !== CONTAINER_POOL_PREFIX) return undefined;
  if (!PRIVATE_BLOCKS.some((block) => within(parsed.base, parsed.prefix, block))) return undefined;
  // Aligned blocks overlap when one holds the other.
  if (
    within(parsed.base, parsed.prefix, [mesh.base, mesh.prefix]) ||
    within(mesh.base, mesh.prefix, [parsed.base, parsed.prefix])
  )
    return undefined;
  return `${dotted(parsed.base)}/${String(parsed.prefix)}`;
}

/** The value of `SHIPKEEP_CONTAINER_POOL` that turns the private network off. */
export const CONTAINER_POOL_OFF = 'off';

/**
 * The pools offered when the default does not fit: the other /13s of 10.0.0.0/8, then one of the
 * shared range. Never 172.16.0.0/12, where Docker puts its default bridge and networks.
 */
const CONTAINER_POOL_CANDIDATES = [
  ...[216, 224, 232, 240, 248, 208, 200, 192, 184, 176, 168, 160, 152, 144, 136, 128].map(
    (octet) => `10.${String(octet)}.0.0/13`,
  ),
  ...[120, 112, 104, 96, 88, 80, 72, 64, 56, 48, 40, 32, 24, 16, 8, 0].map(
    (octet) => `10.${String(octet)}.0.0/13`,
  ),
  '100.64.0.0/13',
];

/**
 * The installation's container pool, from `SHIPKEEP_CONTAINER_POOL` (`text`; undefined or empty
 * when unset) and the WireGuard pool:
 * - `pool`, in canonical text;
 * - `invalid`, for a value set that the agent would refuse: the control plane refuses to start;
 * - `off`, chosen with `off`, or when it is unset and the default overlaps the WireGuard pool,
 *   which an installation may have chosen before ADR 0034: the private network stays off, and the
 *   mesh works as before.
 * `invalid` and an `off` not chosen carry a pool that would fit, to suggest.
 */
export function containerPoolSetting(
  text: string | undefined,
  wireGuard: WireGuardPool,
):
  | { readonly kind: 'pool'; readonly pool: string }
  | { readonly kind: 'off'; readonly chosen: true }
  | { readonly kind: 'invalid' | 'off'; readonly chosen?: false; readonly suggestion: string } {
  const unset = text === undefined || text === '';
  if (text === CONTAINER_POOL_OFF) return { kind: 'off', chosen: true };
  const pool = parseContainerPool(unset ? DEFAULT_CONTAINER_POOL : text, wireGuard);
  if (pool) return { kind: 'pool', pool };
  const suggestion =
    CONTAINER_POOL_CANDIDATES.find((candidate) => parseContainerPool(candidate, wireGuard)) ??
    '100.64.0.0/13';
  return { kind: unset ? 'off' : 'invalid', suggestion };
}

/**
 * A server's container block (ADR 0034): block `n` of the pool for host `n` of its organization's
 * /24, as the agent derives it from the server's WireGuard address. Throws on anything else: the
 * pool is checked at startup and the addresses come from the store.
 */
export function containerBlockOf(pool: string, address: string): string {
  const parsed = cidr(pool);
  const host = ipv4(address);
  if (!parsed || parsed.prefix !== CONTAINER_POOL_PREFIX || host === undefined)
    throw new Error('not a container pool and a WireGuard address');
  const base = parsed.base + (host % 256) * 2 ** (32 - CONTAINER_BLOCK_PREFIX);
  return `${dotted(base)}/${String(CONTAINER_BLOCK_PREFIX)}`;
}

/** A server's environments: the 64 /27s of its /21 block, numbered from 0 (ADR 0034). */
export const ENVIRONMENT_SUBNETS = 64;
const ENVIRONMENT_SUBNET_PREFIX = 27;
/** A container's host in its environment's /27: `.2` to `.30`; `.1` is the agent's gateway. */
export const FIRST_CONTAINER_HOST = 2;
export const LAST_CONTAINER_HOST = 30;

/**
 * The /27 numbered `index` (0 to 63) of a server's /21 `block`. Throws on anything else: blocks
 * come from `containerBlockOf`, indexes from the store's checks.
 */
export function environmentSubnetOf(block: string, index: number): string {
  const parsed = cidr(block);
  if (
    !parsed ||
    parsed.prefix !== CONTAINER_BLOCK_PREFIX ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= ENVIRONMENT_SUBNETS
  )
    throw new Error('not a container block and an environment subnet index');
  const base = parsed.base + index * 2 ** (32 - ENVIRONMENT_SUBNET_PREFIX);
  return `${dotted(base)}/${String(ENVIRONMENT_SUBNET_PREFIX)}`;
}

/** The address of host `host` (2 to 30) of an environment's /27 `subnet`. Throws on anything else. */
export function containerAddressOf(subnet: string, host: number): string {
  const parsed = cidr(subnet);
  if (
    !parsed ||
    parsed.prefix !== ENVIRONMENT_SUBNET_PREFIX ||
    !Number.isInteger(host) ||
    host < FIRST_CONTAINER_HOST ||
    host > LAST_CONTAINER_HOST
  )
    throw new Error('not an environment subnet and a container host');
  return dotted(parsed.base + host);
}

/**
 * How organizations' ranges relate (ADR 0037), from `SHIPKEEP_WIREGUARD_RANGES`: `unique` in the
 * installation, as ADR 0033 gave them, or `per-organization`, where they repeat across
 * organizations and the pool bounds no number of them.
 */
export const WIREGUARD_RANGE_MODES = ['unique', 'per-organization'] as const;
export type WireGuardRangeMode = (typeof WIREGUARD_RANGE_MODES)[number];

/** The networks of a server's facts that are read (ADR 0037): an agent sends 64 at most. */
export const MAX_REPORTED_NETWORKS = 64;

/** Aligned IPv4 CIDRs overlap when one holds the other. */
function overlaps(
  a: { base: number; prefix: number },
  b: { base: number; prefix: number },
): boolean {
  return (
    within(a.base, a.prefix, [b.base, b.prefix]) || within(b.base, b.prefix, [a.base, a.prefix])
  );
}

/**
 * The range an organization gets with its first server (ADR 0033, ADR 0037): the lowest /24 of the
 * pool that is not taken and that overlaps none of `reported`, the networks that server reports in
 * private space. When each one left overlaps one of them, the lowest one left: that server's mesh
 * then stays down, as for any overlap. Undefined when every one is taken.
 * - `taken` holds the ranges already given, in canonical text; one outside the pool blocks nothing.
 *   With `per-organization` ranges, the caller passes none.
 * - `reported` comes from the agent: only its first 64 entries are read, and each that is not an
 *   aligned IPv4 CIDR is ignored, so an agent that predates them, or sends anything else, gets the
 *   lowest range.
 */
export function nextWireGuardRange(
  pool: WireGuardPool,
  taken: readonly string[],
  reported: readonly string[] = [],
): string | undefined {
  const parsed = cidr(pool.cidr);
  if (!parsed) return undefined;
  const used = new Set(taken);
  const networks = reported.slice(0, MAX_REPORTED_NETWORKS).flatMap((text: unknown) => {
    const network = typeof text === 'string' ? cidr(text) : undefined;
    return network ? [network] : [];
  });
  let lowest: string | undefined;
  for (let index = 0; index < pool.ranges; index++) {
    const range = { base: parsed.base + index * 256, prefix: RANGE_PREFIX };
    const text = `${dotted(range.base)}/${String(RANGE_PREFIX)}`;
    if (used.has(text)) continue;
    if (!networks.some((network) => overlaps(range, network))) return text;
    lowest ??= text;
  }
  return lowest;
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
