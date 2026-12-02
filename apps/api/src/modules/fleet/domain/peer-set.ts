// The peer sets of an organization's WireGuard mesh (ADR 0033): which servers are in it, and what
// each one is told about the others.

import type { NodeRecord } from './node';

/** The mesh's UDP port, the one the installer checks and the agent listens on. */
export const MESH_PORT = 51820;
/** Keeps a server's NAT mapping open, and its peers learning where it is (ADR 0033). */
export const PEER_KEEPALIVE_SECONDS = 25;

/**
 * How far ahead of the control plane's clock a reported version may be. Versions follow the
 * clock in milliseconds, so a server can only hold one at most a burst of changes ahead of it; a
 * day leaves room for a clock set back a little, and keeps every version far below PostgreSQL's
 * bigint limit.
 */
export const MAX_VERSION_AHEAD_MS = 24 * 60 * 60_000;

/**
 * The version a server reports, or 0 (none) when it is further ahead of `now` than any version
 * the control plane can have issued: a bogus or hostile report never moves the mesh's version.
 */
export function plausibleVersion(reported: bigint, now: Date): bigint {
  const ceiling = BigInt(now.getTime() + MAX_VERSION_AHEAD_MS);
  return reported >= 0n && reported <= ceiling ? reported : 0n;
}

/** A server of the mesh: it has a key and an address, and is not removed. */
export interface MeshMember {
  readonly id: string;
  readonly address: string;
  readonly publicKey: string;
  readonly publicAddresses: readonly string[];
  /** Where a server with a public address last heard it from: its NAT's mapping. */
  readonly seenEndpoint?: string | null;
}

export interface PeerSetPeer {
  readonly nodeId: string;
  readonly publicKey: string;
  /** `host:port`, or empty for a server with no public address, reached from behind its NAT. */
  readonly endpoint: string;
  readonly allowedIps: readonly string[];
  readonly keepaliveSeconds: number;
}

/** What one server is told: the shape of `ConfigurePeers`. */
export interface PeerSet {
  readonly version: bigint;
  /** The server's own address with its organization's prefix. */
  readonly localAddress: string;
  readonly listenPort: number;
  readonly peers: readonly PeerSetPeer[];
}

/**
 * The servers of the mesh among an organization's nodes, oldest first: every node with a key and
 * an address that is not removed, except a control-plane-only machine, which joins later.
 */
export function meshMembers(nodes: readonly NodeRecord[]): MeshMember[] {
  return [...nodes]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .flatMap((node) =>
      node.status !== 'removed' &&
      node.facts['role'] !== 'control-plane-only' &&
      node.wireguardIp &&
      node.wireguardPublicKey
        ? [
            {
              id: node.id,
              address: node.wireguardIp,
              publicKey: node.wireguardPublicKey,
              publicAddresses: node.publicAddresses,
              seenEndpoint: node.seenEndpoint ?? null,
            },
          ]
        : [],
    );
}

/**
 * Where a server is reached: its first public address on the mesh's port; else, behind a NAT,
 * where a server with a public address last heard it from (endpoint discovery); else nowhere.
 */
export function meshEndpoint(member: MeshMember): string {
  const address = member.publicAddresses[0];
  if (!address) return member.seenEndpoint ?? '';
  return address.includes(':')
    ? `[${address}]:${String(MESH_PORT)}`
    : `${address}:${String(MESH_PORT)}`;
}

/** What `member` is told at `version`: every other member, each with its address alone. */
export function peerSetFor(
  member: MeshMember,
  members: readonly MeshMember[],
  version: bigint,
): PeerSet {
  return {
    version,
    localAddress: `${member.address}/24`,
    listenPort: MESH_PORT,
    peers: members
      .filter((peer) => peer.id !== member.id)
      .map((peer) => ({
        nodeId: peer.id,
        publicKey: peer.publicKey,
        endpoint: meshEndpoint(peer),
        allowedIps: [`${peer.address}/32`],
        keepaliveSeconds: PEER_KEEPALIVE_SECONDS,
      })),
  };
}

/**
 * The addresses of removed servers that no server of the mesh uses any more (ADR 0033, #604): each
 * was left out of the sets from a version that every member says it holds, or a later one, up to
 * `current`, the organization's version. A member that never applied a set, offline for example,
 * keeps them all until it does or leaves. So does a member that holds a version above `current`:
 * it was issued before a restore of the control plane, for a set that may still hold them.
 */
export function releasableAddresses(
  nodes: readonly NodeRecord[],
  current: bigint,
): { readonly id: string; readonly address: string }[] {
  const members = new Set(meshMembers(nodes).map((member) => member.id));
  let oldest: bigint | undefined;
  for (const node of nodes) {
    if (!members.has(node.id)) continue;
    const reported = node.peerListVersion ?? 0n;
    const held = reported > current ? 0n : reported;
    if (oldest === undefined || held < oldest) oldest = held;
  }
  return nodes.flatMap((node) =>
    node.status === 'removed' &&
    node.wireguardIp &&
    node.droppedVersion &&
    (oldest === undefined || node.droppedVersion <= oldest)
      ? [{ id: node.id, address: node.wireguardIp }]
      : [],
  );
}

/**
 * The canonical text of an endpoint a server reported (`ip:port`, IPv6 in brackets), or undefined
 * unless it is an IP address `isPublic` accepts and a port from 1 to 65535, in that very form.
 */
export function seenEndpoint(
  text: string,
  canonicalIp: (value: string) => string | undefined,
  isPublic: (address: string) => boolean,
): string | undefined {
  if (text.length > 64) return undefined;
  // An IPv6 address is bracketed, an IPv4 one never: one spelling per endpoint.
  const bracketed = /^\[([0-9a-f:.]+)\]:([1-9][0-9]{0,4})$/.exec(text);
  const match = bracketed ?? /^([0-9.]+):([1-9][0-9]{0,4})$/.exec(text);
  const raw = match?.at(1);
  const port = Number(match?.at(2));
  if (raw === undefined || !(port <= 65_535)) return undefined;
  const address = canonicalIp(raw);
  if (!address || address !== raw || address.includes(':') !== (bracketed !== null))
    return undefined;
  if (!isPublic(address)) return undefined;
  return text;
}
