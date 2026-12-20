// Private addresses (ADR 0034): an environment's /27 on a server, and its containers' addresses.

import {
  createEvent,
  type DomainEvent,
  type SchedulableNode,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { FIRST_CONTAINER_HOST, LAST_CONTAINER_HOST } from '../../fleet/domain/wireguard';

/** The lowest whole number from `first` to `last` that `taken` does not hold, or undefined. */
export function lowestFree(
  taken: Iterable<number>,
  first: number,
  last: number,
): number | undefined {
  const used = new Set(taken);
  for (let value = first; value <= last; value++) if (!used.has(value)) return value;
  return undefined;
}

/** How an environment stands on a server, for a deployment of one of its applications. */
export interface EnvironmentOnServer {
  /** Its unreleased /27 there, and how many of the /27's hosts a row holds, released or not. */
  readonly subnet?: { readonly index: number; readonly usedHosts: number };
  /** A placed replica of another of its applications runs there on its plain network. */
  readonly plainNeighbour: boolean;
  /** The server has a /27 left to give. */
  readonly subnetLeft: boolean;
}

/** The network a deployment's replicas take on one server. */
export type ServerNetwork =
  | { readonly kind: 'plain' }
  | { readonly kind: 'routed'; readonly block: string; readonly freeAddresses: number }
  | { readonly kind: 'unready' };

/**
 * The network a deployment's replicas take on a server (ADR 0034), so that moving to the routed
 * network never cuts an application off from the others of its environment there: a container
 * is on one network. `block` is the server's container block when it serves routed networks.
 * - Once the environment holds a /27 there, it stays on its routed network: a server that
 *   cannot serve it now takes none of its replicas.
 * - While another of its applications runs there on its plain network, it stays on it.
 * - Otherwise its replicas take its routed network where the server serves routed networks.
 * Free addresses count every row of the /27, which the replicas being replaced keep until the
 * switch and released ones until they are freed.
 */
export function serverNetwork(
  block: string | undefined,
  on: EnvironmentOnServer | undefined,
): ServerNetwork {
  const hosts = LAST_CONTAINER_HOST - FIRST_CONTAINER_HOST + 1;
  if (on?.subnet) {
    if (block === undefined) return { kind: 'unready' };
    return { kind: 'routed', block, freeAddresses: Math.max(0, hosts - on.subnet.usedHosts) };
  }
  if (block === undefined || on?.plainNeighbour) return { kind: 'plain' };
  return { kind: 'routed', block, freeAddresses: on?.subnetLeft === false ? 0 : hosts };
}

/** These networks once so many more addresses of each server are taken, by server id. */
export function withAddressesTaken(
  networks: ReadonlyMap<string, ServerNetwork>,
  taken: ReadonlyMap<string, number>,
): ReadonlyMap<string, ServerNetwork> {
  if (!taken.size) return networks;
  return new Map(
    [...networks].map(([nodeId, network]): [string, ServerNetwork] => {
      if (network.kind !== 'routed') return [nodeId, network];
      const freeAddresses = Math.max(0, network.freeAddresses - (taken.get(nodeId) ?? 0));
      return [nodeId, { ...network, freeAddresses }];
    }),
  );
}

/** A server as placement sees it, with what the environment's network leaves there. */
export function onNetwork(
  node: SchedulableNode,
  network: ServerNetwork | undefined,
): SchedulableNode {
  if (network?.kind === 'routed') return { ...node, freeAddresses: network.freeAddresses };
  return network?.kind === 'unready' ? { ...node, privateNetworkUnready: true } : node;
}

/** An environment got a /27 on a server: its network there will take it. */
export function environmentSubnetAssigned(input: {
  organizationId: string;
  projectId: string;
  environmentId: string;
  nodeId: string;
  subnet: string;
}): DomainEvent {
  return createEvent({
    type: 'environment_subnet.assigned',
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'environment', id: input.environmentId },
    payload: { projectId: input.projectId, nodeId: input.nodeId, subnet: input.subnet },
  });
}

/** A container got its address in its environment's /27, which it keeps across restarts. */
export function containerAddressAssigned(input: {
  organizationId: string;
  allocationId: string;
  nodeId: string;
  address: string;
}): DomainEvent {
  return createEvent({
    type: 'container_address.assigned',
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'allocation', id: input.allocationId },
    payload: { nodeId: input.nodeId, address: input.address },
  });
}

/**
 * A /27 or an address left the private network: the set at `version` is the first sent without
 * it. Kept until every server holds that version or a later one. `text` is null when its server
 * has no block any more (removed).
 */
export function privateAddressReleased(input: {
  organizationId: string;
  nodeId: string;
  kind: 'environment_subnet' | 'container_address';
  text: string | null;
  version: bigint;
}): DomainEvent {
  return createEvent({
    type: `${input.kind}.released`,
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'node', id: input.nodeId },
    payload: {
      [input.kind === 'environment_subnet' ? 'subnet' : 'address']: input.text,
      version: input.version.toString(),
    },
  });
}

/** A released /27 or address was deleted, once every server dropped it: it can be given again. */
export function privateAddressFreed(input: {
  organizationId: string;
  nodeId: string;
  kind: 'environment_subnet' | 'container_address';
  text: string | null;
}): DomainEvent {
  return createEvent({
    type: `${input.kind}.freed`,
    organizationId: input.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'node', id: input.nodeId },
    payload: { [input.kind === 'environment_subnet' ? 'subnet' : 'address']: input.text },
  });
}
