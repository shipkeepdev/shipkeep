// Private addresses (ADR 0034): an environment's /27 on a server, and its containers' addresses.

import { createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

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
