import { Inject, Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { wireguardRangeAssigned } from '../domain/events';
import {
  nextWireGuardAddress,
  nextWireGuardRange,
  type WireGuardPool,
  type WireGuardRangeMode,
} from '../domain/wireguard';

import { WIREGUARD_POOL, WIREGUARD_RANGES, WIREGUARD_STORE, type WireGuardStore } from './ports';

/**
 * Gives a node its address in its organization's WireGuard range, and the organization its range
 * when it has none yet (ADR 0033): one that overlaps none of the networks that node reports
 * (ADR 0037). With `unique` ranges, no other organization's either; with `per-organization` ones,
 * ranges repeat across organizations, and the pool bounds no number of them. Run under
 * `runTenant(organizationId)`, in the transaction that records the node: the locks it takes hold
 * until that transaction ends, so two enrollments never get the same unique range, nor two ranges
 * for one organization, nor the same address.
 */
@Injectable()
export class WireGuardAddresses {
  constructor(
    @Inject(WIREGUARD_STORE) private readonly store: WireGuardStore,
    @Inject(WIREGUARD_POOL) private readonly pool: WireGuardPool,
    private readonly events: DomainEventBus,
    @Inject(WIREGUARD_RANGES) private readonly mode: WireGuardRangeMode,
  ) {}

  /**
   * `reported` holds the networks the node reports in private space (`NodeFacts.private_prefixes`):
   * the organization's range, when this node gives it one, overlaps none of them if it can.
   */
  async nextAddress(
    organizationId: string,
    nodeId: string,
    reported: readonly string[] = [],
  ): Promise<string> {
    const range = await this.rangeOf(organizationId, nodeId, reported);
    await this.store.lockAddresses(organizationId);
    const address = nextWireGuardAddress(range, await this.store.addresses(organizationId));
    if (!address)
      throw new ConflictError(
        'wireguard_range_full',
        "This organization's private network has no address left: 254 servers at most.",
      );
    return address;
  }

  private async rangeOf(
    organizationId: string,
    nodeId: string,
    reported: readonly string[],
  ): Promise<string> {
    const known = await this.store.rangeOf(organizationId);
    if (known) return known;
    const unique = this.mode === 'unique';
    if (unique) await this.store.lockRanges();
    else await this.store.lockRangeOf(organizationId);
    // Another enrollment of the same organization may have given it one while this one waited.
    const given = await this.store.rangeOf(organizationId);
    if (given) return given;
    // Ranges that repeat depend on no other organization's: the pool is never exhausted.
    const taken = unique ? await this.store.ranges() : [];
    const network = nextWireGuardRange(this.pool, taken, reported);
    if (!network)
      throw new ConflictError(
        'wireguard_pool_exhausted',
        "The installation's private network has no range left for another organization.",
      );
    await this.store.insertRange(organizationId, network, !unique);
    await this.events.publish([wireguardRangeAssigned({ organizationId, network, nodeId })]);
    return network;
  }
}
