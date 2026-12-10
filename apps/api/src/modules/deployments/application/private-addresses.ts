import { Inject, Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  containerAddressOf,
  ENVIRONMENT_SUBNETS,
  environmentSubnetOf,
  FIRST_CONTAINER_HOST,
  LAST_CONTAINER_HOST,
} from '../../fleet/domain/wireguard';
import {
  containerAddressAssigned,
  environmentSubnetAssigned,
  lowestFree,
} from '../domain/private-addresses';

import { PRIVATE_ADDRESS_STORE, type PrivateAddressStore } from './ports';

/** An environment's /27 on a server: its index in the server's block, and its CIDR. */
export interface EnvironmentSubnet {
  readonly index: number;
  readonly subnet: string;
}

/**
 * Gives environments their /27 on a server and containers their address in it (ADR 0034). Run
 * under `runTenant(organizationId)`, in the transaction that places the containers: the
 * organization's lock holds until it ends, so two placements never get the same /27 or address,
 * and one over several servers never waits on another for a server. Nothing given is
 * given again before its row is deleted, once every server dropped it.
 */
@Injectable()
export class PrivateAddresses {
  constructor(
    @Inject(PRIVATE_ADDRESS_STORE) private readonly store: PrivateAddressStore,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * The /27 an environment holds on a node, given now when it holds none: the lowest index that no
   * row of the node holds. `block` is the node's container block (`containerBlockOf`). Give it in
   * the transaction that places the environment's replica there: a private network set run
   * releases a /27 that no placed replica holds.
   */
  async subnetFor(input: {
    organizationId: string;
    projectId: string;
    environmentId: string;
    nodeId: string;
    block: string;
  }): Promise<EnvironmentSubnet> {
    const { organizationId, projectId, environmentId, nodeId, block } = input;
    await this.store.lock(organizationId);
    const held = await this.store.heldSubnet(organizationId, environmentId, nodeId);
    if (held !== undefined) return { index: held, subnet: environmentSubnetOf(block, held) };
    const index = lowestFree(
      await this.store.subnetIndexes(organizationId, nodeId),
      0,
      ENVIRONMENT_SUBNETS - 1,
    );
    if (index === undefined)
      throw new ConflictError(
        'environment_subnets_full',
        'This server holds the networks of 64 environments, the most it can. Deploy this environment on another server, or wait until the networks of environments that left this one are freed: that happens once every server has applied the latest private network set, so a server that stays offline holds them back until it reconnects or is removed.',
      );
    await this.store.insertSubnet({
      organizationId,
      nodeId,
      subnetIndex: index,
      projectId,
      environmentId,
    });
    const subnet = environmentSubnetOf(block, index);
    await this.events.publish([
      environmentSubnetAssigned({ organizationId, projectId, environmentId, nodeId, subnet }),
    ]);
    return { index, subnet };
  }

  /**
   * The address an allocation holds, given now when it holds none: the lowest host of its
   * environment's /27 on its node that no row holds.
   */
  async addressFor(input: {
    organizationId: string;
    allocationId: string;
    nodeId: string;
    subnet: EnvironmentSubnet;
  }): Promise<string> {
    const { organizationId, allocationId, nodeId, subnet } = input;
    await this.store.lock(organizationId);
    const held = await this.store.addressOf(organizationId, allocationId);
    if (held) {
      // An allocation belongs to one environment and one node: its address is in that /27.
      if (held.subnetIndex !== subnet.index)
        throw new Error("an allocation's address is outside its environment's subnet");
      return containerAddressOf(subnet.subnet, held.host);
    }
    const host = lowestFree(
      await this.store.hosts(organizationId, nodeId, subnet.index),
      FIRST_CONTAINER_HOST,
      LAST_CONTAINER_HOST,
    );
    if (host === undefined)
      throw new ConflictError(
        'container_addresses_full',
        'This environment runs 29 containers on this server, the most one environment can. Place some of its replicas on another server, or wait until the addresses of containers that stopped are freed: that happens once every server has applied the latest private network set, so a server that stays offline holds them back until it reconnects or is removed.',
      );
    await this.store.insertAddress({
      organizationId,
      nodeId,
      subnetIndex: subnet.index,
      host,
      allocationId,
    });
    const address = containerAddressOf(subnet.subnet, host);
    await this.events.publish([
      containerAddressAssigned({ organizationId, allocationId, nodeId, address }),
    ]);
    return address;
  }
}
