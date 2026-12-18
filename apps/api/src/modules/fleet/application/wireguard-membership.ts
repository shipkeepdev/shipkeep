import { Inject, Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { nodeWireguardAddressAssigned, nodeWireguardKeyChanged } from '../domain/events';
import type { NodeIdentity } from '../domain/node-identity';
import { isWireGuardPublicKey } from '../domain/wireguard';

import { FLEET_TRANSACTION, type FleetTransaction, NODE_STORE, type NodeStore } from './ports';
import { WireGuardAddresses } from './wireguard-addresses';

/**
 * Takes the WireGuard key a node gives in its Hello (ADR 0033). A node enrolled before the mesh
 * gives its key on its next connection, and gets its address in its organization's range then. A
 * key that changed is taken only here, on the node's own authenticated stream. Both are audited in
 * the same transaction.
 */
@Injectable()
export class WireGuardMembership {
  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly addresses: WireGuardAddresses,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Records `publicKey` for the node. An empty key (an agent older than the mesh, or one whose key
   * file it refused) changes nothing, nor does anything but 32 bytes in canonical base64.
   * `reported` holds the networks the node reports in its Hello's facts: the organization's range,
   * when this node gives it one, overlaps none of them if it can (ADR 0037).
   */
  async hello(
    identity: NodeIdentity,
    publicKey: string,
    reported: readonly string[] = [],
  ): Promise<void> {
    if (!isWireGuardPublicKey(publicKey)) return;
    const { organizationId, nodeId } = identity;
    await this.transaction.runTenant(organizationId, async () => {
      const node = await this.nodes.findById(organizationId, nodeId);
      if (!node || node.status === 'removed') return;
      const previous = node.wireguardPublicKey ?? null;
      if (previous === publicKey && node.wireguardIp) return;
      const address =
        node.wireguardIp ?? (await this.addresses.nextAddress(organizationId, nodeId, reported));
      if (!(await this.nodes.setWireGuard(organizationId, nodeId, previous, publicKey, address)))
        throw new ConflictError(
          'node_wireguard_key_changed',
          "The node's WireGuard key changed meanwhile.",
        );
      const changes = [];
      if (previous !== publicKey)
        changes.push(
          nodeWireguardKeyChanged({ organizationId, nodeId, from: previous, to: publicKey }),
        );
      if (!node.wireguardIp)
        changes.push(nodeWireguardAddressAssigned({ organizationId, nodeId, address }));
      await this.events.publish(changes);
    });
  }
}
