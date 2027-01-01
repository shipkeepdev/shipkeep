import { InvalidInputError } from '@shipkeep/domain';

/** Node lifecycle (SPEC section 5.2). */
export const NODE_STATUSES = [
  'enrolling',
  'ready',
  'suspect',
  'down',
  'draining',
  'removed',
] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

/** Hardware and software facts reported by the agent (proto `NodeFacts`), as stored. */
export type NodeFacts = Readonly<Record<string, string | number>>;

export interface NodeRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly name: string;
  readonly status: NodeStatus;
  readonly labels: Readonly<Record<string, string>>;
  readonly facts: NodeFacts;
  /** Declared by an administrator, canonical (`nodePublicAddresses`); empty until set. */
  readonly publicAddresses: readonly string[];
  /** The domain its applications get an address under (ADR 0039); none until an administrator sets it. */
  readonly applicationDomain?: string | null;
  readonly leaseEpoch: number;
  readonly createdAt: Date;
  readonly lastHeartbeatAt: Date | null;
  /** Its address in the organization's WireGuard range (ADR 0033); none before it was given. */
  readonly wireguardIp?: string | null;
  /** The public key of its WireGuard interface, 32 bytes in base64; none until it sent one. */
  readonly wireguardPublicKey?: string | null;
  /** The version of the WireGuard peer set it says it applied (ADR 0033); 0 for none. */
  readonly peerListVersion?: bigint;
  /** Once removed: the version of the first peer set sent without it, until its address is free. */
  readonly droppedVersion?: bigint | null;
  /** Where a server with a public address last heard it from (ADR 0033), `ip:port`. */
  readonly seenEndpoint?: string | null;
  /** The version of the private network set it says it applied (ADR 0034); 0 for none. */
  readonly privateNetworkVersion?: bigint;
  /** Why it says it cannot serve a routed network yet, empty when it can; null before it said. */
  readonly privateNetworkUnready?: string | null;
}

export interface NodeCertificateRecord {
  readonly id: string;
  /** Always the node's organization (composite foreign key). */
  readonly organizationId: string;
  readonly nodeId: string;
  /** Hex serial, unique per installation CA. */
  readonly serial: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly revokedAt: Date | null;
}

const NODE_NAME_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const MAX_FACT_STRING = 256;
const MAX_FACTS = 64;

export function assertNodeName(name: string): void {
  if (!NODE_NAME_RE.test(name)) {
    throw new InvalidInputError(
      'node_name_invalid',
      'node name must match ^[a-z][a-z0-9-]{1,38}[a-z0-9]$',
      {
        name,
      },
    );
  }
}

/** Derives a valid node name from a hostname reported by the agent, or undefined. */
export function nodeNameFromHostname(hostname: string): string | undefined {
  const candidate = hostname
    .toLowerCase()
    .split('.')[0]
    ?.replace(/[^a-z0-9-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return candidate && NODE_NAME_RE.test(candidate) ? candidate : undefined;
}

/**
 * Keeps only well-typed facts of bounded size. Agents are trusted for their own facts but never
 * for the shape of what reaches the database (THREAT_MODEL E2).
 */
export function sanitizeFacts(input: Readonly<Record<string, unknown>>): NodeFacts {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(input).slice(0, MAX_FACTS)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(key)) continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    } else if (typeof value === 'bigint') {
      out[key] = Number(value);
    } else if (typeof value === 'string' && value.length > 0) {
      out[key] = value.slice(0, MAX_FACT_STRING);
    }
  }
  return out;
}

/**
 * An agent version as an agent reports it in Hello: a release (`0.1.0-alpha.3`) or `dev`. Anything
 * else is not stored, so a node keeps the last version it reported correctly.
 */
export const AGENT_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

/** How often an agent sends a heartbeat: its Welcome says so. */
export const HEARTBEAT_EVERY_MS = 5_000;
/**
 * A heartbeat is recorded once the last record is this old: every other one. Not twice the interval,
 * since none arrives to the millisecond: one that came a moment early was left out, and a healthy
 * server, recorded every 15 s, read as suspect just before each record.
 */
export const RECORD_HEARTBEAT_AFTER_MS = 1.5 * HEARTBEAT_EVERY_MS;

/** SPEC 5.2: a node is suspect 15 s after its last heartbeat and down at lease expiry (60 s). */
export const SUSPECT_AFTER_MS = 15_000;
export const DOWN_AFTER_MS = 60_000;

/**
 * The status as observed at `now`: a ready node whose heartbeats stopped reads as suspect, then
 * down. Persisting those transitions with fencing is M4.5; until then this view drives the API and
 * scheduling. While the control plane has listened to the agents for less than the lease, since
 * `listeningSince`, a server it has not heard yet is suspect, not down: it was not there to hear it.
 */
export function observedStatus(
  node: Pick<NodeRecord, 'status' | 'lastHeartbeatAt'>,
  now: Date,
  listeningSince?: Date,
): NodeStatus {
  if (node.status !== 'ready') return node.status;
  const age = node.lastHeartbeatAt ? now.getTime() - node.lastHeartbeatAt.getTime() : Infinity;
  const listened = listeningSince ? now.getTime() - listeningSince.getTime() : Infinity;
  if (age >= DOWN_AFTER_MS && listened >= DOWN_AFTER_MS) return 'down';
  return age >= SUSPECT_AFTER_MS ? 'suspect' : 'ready';
}

/** A connected agent's heartbeat makes a node ready, except while draining or once removed. */
export function statusAfterHeartbeat(status: NodeStatus): NodeStatus {
  return status === 'draining' || status === 'removed' ? status : 'ready';
}

/** SPIFFE identity encoded in every node certificate (SPEC section 3.2). */
export function nodeSpiffeId(organizationId: string, nodeId: string): string {
  return `spiffe://shipkeep/${organizationId}/node/${nodeId}`;
}

const SPIFFE_RE = /^spiffe:\/\/shipkeep\/([0-9a-f-]{36})\/node\/([0-9a-f-]{36})$/;

export function parseNodeSpiffeId(
  uri: string,
): { organizationId: string; nodeId: string } | undefined {
  const match = SPIFFE_RE.exec(uri);
  if (!match?.[1] || !match[2]) return undefined;
  return { organizationId: match[1], nodeId: match[2] };
}
