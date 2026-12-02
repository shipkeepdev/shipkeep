import { Inject, Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { wireguardRangeAssigned } from '../domain/events';
import { nextWireGuardAddress, nextWireGuardRange, type WireGuardPool } from '../domain/wireguard';

import { WIREGUARD_POOL, WIREGUARD_STORE, type WireGuardStore } from './ports';

/**
 * Gives a node its address in its organization's WireGuard range, and the organization its range
 * when it has none yet (ADR 0033). Run under `runTenant(organizationId)`, in the transaction that
 * records the node: the locks it takes hold until that transaction ends, so two enrollments never
 * get the same range or the same address.
 */
@Injectable()
export class WireGuardAddresses {
  constructor(
    @Inject(WIREGUARD_STORE) private readonly store: WireGuardStore,
    @Inject(WIREGUARD_POOL) private readonly pool: WireGuardPool,
    private readonly events: DomainEventBus,
  ) {}

  async nextAddress(organizationId: string, nodeId: string): Promise<string> {
    const range = await this.rangeOf(organizationId, nodeId);
    await this.store.lockAddresses(organizationId);
    const address = nextWireGuardAddress(range, await this.store.addresses(organizationId));
    if (!address)
      throw new ConflictError(
        'wireguard_range_full',
        "This organization's private network has no address left: 254 servers at most.",
      );
    return address;
  }

  private async rangeOf(organizationId: string, nodeId: string): Promise<string> {
    const known = await this.store.rangeOf(organizationId);
    if (known) return known;
    await this.store.lockRanges();
    // Another enrollment of the same organization may have given it one while this one waited.
    const given = await this.store.rangeOf(organizationId);
    if (given) return given;
    const network = nextWireGuardRange(this.pool, await this.store.ranges());
    if (!network)
      throw new ConflictError(
        'wireguard_pool_exhausted',
        "The installation's private network has no range left for another organization.",
      );
    await this.store.insertRange(organizationId, network);
    await this.events.publish([wireguardRangeAssigned({ organizationId, network, nodeId })]);
    return network;
  }
}
