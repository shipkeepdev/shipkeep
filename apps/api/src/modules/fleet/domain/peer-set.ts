// The peer sets of an organization's WireGuard mesh (ADR 0033): which servers are in it, and what
// each one is told about the others.

import type { NodeRecord } from './node';

/** The mesh's UDP port, the one the installer checks and the agent listens on. */
export const MESH_PORT = 51820;
/** Keeps a server's NAT mapping open, and its peers learning where it is (ADR 0033). */
export const PEER_KEEPALIVE_SECONDS = 25;

/** A server of the mesh: it has a key and an address, and is not removed. */
export interface MeshMember {
  readonly id: string;
  readonly address: string;
  readonly publicKey: string;
  readonly publicAddresses: readonly string[];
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
            },
          ]
        : [],
    );
}

/** Where a server is reached: its first public address on the mesh's port, or nowhere. */
export function meshEndpoint(member: MeshMember): string {
  const address = member.publicAddresses[0];
  if (!address) return '';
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
