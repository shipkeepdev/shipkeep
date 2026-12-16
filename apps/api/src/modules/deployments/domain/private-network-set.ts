// The private network set of each server (ADR 0034): for every environment it holds, its routed
// network, the same environment's subnets on the other servers, and its names.

import { createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import { agentReportsPrivateNetwork } from '../../fleet/domain/private-network';
import {
  containerAddressOf,
  containerBlockOf,
  environmentSubnetOf,
} from '../../fleet/domain/wireguard';

import { routedEnvironmentNetwork } from './container-plan';

/** What the agent takes of one environment: more is refused whole (privnet.Validate). */
export const MAX_NAMES = 256;
export const MAX_NAME_ADDRESSES = 64;

/** A label or an environment or project slug, as the agent reads them in a zone. */
const LABEL = /^[a-z][a-z0-9-]{0,39}$/;

/** A server that takes private network sets: its WireGuard address derives its container block. */
export interface SetMember {
  readonly id: string;
  readonly address: string;
}

/** A node of the organization, as the sets see it. */
export interface SetNode {
  readonly id: string;
  readonly role: unknown;
  readonly wireguardIp: string | null;
  readonly wireguardPublicKey: string | null;
  readonly agentVersion: unknown;
  /** The version of the set it says it holds. */
  readonly held: bigint;
}

/**
 * The servers that take private network sets: those of the mesh (ADR 0033), whose agent
 * implements ADR 0034. An older agent refuses the action, and a control-plane-only machine holds
 * no environment. Sorted by id.
 */
export function setMembers(nodes: readonly SetNode[]): SetMember[] {
  return [...nodes]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .flatMap((node) =>
      takesSets(node) && node.wireguardIp ? [{ id: node.id, address: node.wireguardIp }] : [],
    );
}

/** Whether a node takes private network sets (setMembers). */
function takesSets(node: {
  readonly role: unknown;
  readonly wireguardIp?: string | null;
  readonly wireguardPublicKey?: string | null;
  readonly agentVersion: unknown;
}): boolean {
  return (
    node.role !== 'control-plane-only' &&
    Boolean(node.wireguardIp) &&
    Boolean(node.wireguardPublicKey) &&
    agentReportsPrivateNetwork(node.agentVersion)
  );
}

/**
 * The container block of a server that serves routed networks (ADR 0034): it takes private
 * network sets, which name its networks, and it reported nothing in the way; undefined for any
 * other, or while the pool is off. Both are asked: what it reported may predate a change of its
 * agent or of its key. Its replicas get an address there; the others keep their plain network.
 */
export function routedBlock(
  node: {
    readonly wireguardIp?: string | null;
    readonly wireguardPublicKey?: string | null;
    readonly privateNetworkUnready?: string | null;
    readonly facts: Readonly<Record<string, unknown>>;
  },
  pool: string,
): string | undefined {
  return pool &&
    node.wireguardIp &&
    node.privateNetworkUnready === '' &&
    takesSets({ ...node, role: node.facts['role'], agentVersion: node.facts['agent_version'] })
    ? containerBlockOf(pool, node.wireguardIp)
    : undefined;
}

/** An environment's unreleased /27 on a server, while the environment exists. */
export interface HeldSubnet {
  readonly nodeId: string;
  readonly index: number;
  readonly environmentId: string;
  readonly environmentName: string;
  readonly projectSlug: string;
}

/** An unreleased container address, with its application's name and whether it serves. */
export interface HeldAddress {
  readonly nodeId: string;
  readonly index: number;
  readonly host: number;
  readonly application: string | null;
  /** Its replica is placed: neither stopped nor deleted. */
  readonly placed: boolean;
  /** Placed, and last seen by its server in a state that keeps its names (keepsNames). */
  readonly serving: boolean;
}

/**
 * Whether a replica last seen in this state keeps its names (ADR 0034): running, or restarting,
 * which Docker reports between two starts its restart policy makes. A container that crashes in a
 * loop then keeps its names, rather than change the set of every server at each start; it loses
 * them once Docker stops restarting it, or a deployment stops it.
 */
export function keepsNames(state: string | undefined): boolean {
  return state === 'running' || state === 'restarting';
}

/** A /27 of a server's block, by its index. */
export interface SubnetKey {
  readonly nodeId: string;
  readonly index: number;
}

/** A container address, by its /27 and its host. */
export interface AddressKey extends SubnetKey {
  readonly host: number;
}

/**
 * What leaves the private network at the next set (ADR 0034): the address of a replica that is
 * no longer placed, and the /27 of an environment that is deleted (`orphans`), or that no placed
 * replica holds on that server any more. A /27 that still holds the address of a placed replica
 * stays, whatever else says it left: its container would lose its network.
 */
export function leavingRows(input: {
  readonly subnets: readonly HeldSubnet[];
  readonly orphans: readonly SubnetKey[];
  readonly addresses: readonly HeldAddress[];
  readonly placed: readonly { readonly nodeId: string; readonly environmentId: string }[];
}): { subnets: SubnetKey[]; addresses: AddressKey[] } {
  const key = (row: SubnetKey) => `${row.nodeId}/${String(row.index)}`;
  const holding = new Set(input.placed.map((row) => `${row.nodeId}/${row.environmentId}`));
  const kept = new Set(input.addresses.filter((row) => row.placed).map(key));
  const subnets = [
    ...input.orphans,
    ...input.subnets.filter((row) => !holding.has(`${row.nodeId}/${row.environmentId}`)),
  ]
    .filter((row) => !kept.has(key(row)))
    .map(({ nodeId, index }) => ({ nodeId, index }));
  const addresses = input.addresses
    .filter((row) => !row.placed)
    .map(({ nodeId, index, host }) => ({ nodeId, index, host }));
  return { subnets, addresses };
}

/**
 * The version up to which what was released can be freed: the lowest that a server taking sets
 * holds and was sent by this control plane (`vouched`), or the organization's own version when no
 * server takes sets. A server that missed every set holds 0, and frees nothing.
 */
export function freeableUpTo(
  members: readonly SetMember[],
  vouched: ReadonlyMap<string, bigint>,
  current: bigint,
): bigint {
  return members.reduce((lowest, member) => {
    const held = vouched.get(member.id) ?? 0n;
    return held < lowest ? held : lowest;
  }, current);
}

export interface InternalNameSet {
  readonly label: string;
  readonly addresses: readonly string[];
}

export interface EnvironmentSet {
  readonly network: string;
  /** Its /27's index in the server's block, as the control plane records it. */
  readonly index: number;
  readonly subnet: string;
  readonly zone: string;
  readonly remoteSubnets: readonly string[];
  readonly names: readonly InternalNameSet[];
}

export interface PrivateNetworkSet {
  readonly version: bigint;
  readonly containerPool: string;
  readonly block: string;
  readonly environments: readonly EnvironmentSet[];
}

/** The zone of an environment's names, or undefined when a slug is not one the agent takes. */
export function zoneOf(environmentName: string, projectSlug: string): string | undefined {
  return LABEL.test(environmentName) && LABEL.test(projectSlug)
    ? `${environmentName}.${projectSlug}.internal`
    : undefined;
}

/**
 * The set `member` gets at `version`. Only the subnets and addresses of servers in `members` count:
 * a server outside them has no block that the others route. Everything is sorted, so that one
 * state always gives the same set. Names go past the agent's limits only with more than 256
 * applications in an environment, or more than 64 running replicas of one: the lowest are kept.
 */
export function privateNetworkSetFor(
  member: SetMember,
  input: {
    readonly version: bigint;
    readonly pool: string;
    readonly members: readonly SetMember[];
    readonly subnets: readonly HeldSubnet[];
    readonly addresses: readonly HeldAddress[];
  },
): PrivateNetworkSet {
  const { version, pool, members, subnets, addresses } = input;
  const blocks = new Map(members.map((node) => [node.id, containerBlockOf(pool, node.address)]));
  const subnetText = (subnet: { nodeId: string; index: number }): string | undefined => {
    const block = blocks.get(subnet.nodeId);
    return block === undefined ? undefined : environmentSubnetOf(block, subnet.index);
  };
  const block = containerBlockOf(pool, member.address);
  const environments: EnvironmentSet[] = [];
  const local = subnets
    .filter((subnet) => subnet.nodeId === member.id)
    .sort((a, b) => a.index - b.index);
  for (const held of local) {
    const zone = zoneOf(held.environmentName, held.projectSlug);
    if (zone === undefined) continue;
    const own = subnets.filter((subnet) => subnet.environmentId === held.environmentId);
    const remoteSubnets = own
      .filter((subnet) => subnet.nodeId !== member.id)
      .flatMap((subnet) => subnetText(subnet) ?? [])
      .sort(byAddress);
    // Which /27 of which server is this environment's: an address elsewhere is no name of it.
    const mine = new Set(own.map((subnet) => `${subnet.nodeId}/${String(subnet.index)}`));
    const byLabel = new Map<string, string[]>();
    for (const address of addresses) {
      if (!address.serving || address.application === null || !LABEL.test(address.application))
        continue;
      if (!mine.has(`${address.nodeId}/${String(address.index)}`)) continue;
      const subnet = subnetText(address);
      if (subnet === undefined) continue;
      const list = byLabel.get(address.application) ?? [];
      list.push(containerAddressOf(subnet, address.host));
      byLabel.set(address.application, list);
    }
    const names = [...byLabel]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, MAX_NAMES)
      .map(([label, list]) => ({
        label,
        addresses: list.sort(byAddress).slice(0, MAX_NAME_ADDRESSES),
      }));
    environments.push({
      network: routedEnvironmentNetwork(held.environmentId),
      index: held.index,
      subnet: environmentSubnetOf(block, held.index),
      zone,
      remoteSubnets,
      names,
    });
  }
  return { version, containerPool: pool, block, environments };
}

/** Orders IPv4 addresses and prefixes by their address, as numbers. */
function byAddress(a: string, b: string): number {
  return numeric(a) - numeric(b);
}

function numeric(text: string): number {
  const [address = ''] = text.split('/');
  return address.split('.').reduce((value, part) => value * 256 + Number(part), 0);
}

/** The organization's servers were sent their private network set at a new version. */
export function privateNetworkSetsSent(input: {
  organizationId: string;
  version: bigint;
  servers: number;
}): DomainEvent {
  return createEvent({
    type: 'private_network.sets_sent',
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'organization', id: input.organizationId },
    payload: { version: input.version.toString(), servers: input.servers },
  });
}

/**
 * A server holds a version above the organization's: after a restore of the control plane, which
 * then sends every server a set above it.
 */
export function privateNetworkVersionAhead(input: {
  organizationId: string;
  nodeId: string;
  version: bigint;
  current: bigint;
}): DomainEvent {
  return createEvent({
    type: 'private_network.version_ahead',
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'node', id: input.nodeId },
    payload: { version: input.version.toString(), current: input.current.toString() },
  });
}
