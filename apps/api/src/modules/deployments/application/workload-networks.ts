import { Inject, Injectable } from '@nestjs/common';

import { CONTAINER_POOL } from '../../fleet/application/ports';
import {
  containerAddressOf,
  containerBlockOf,
  environmentSubnetOf,
} from '../../fleet/domain/wireguard';
import { type Allocation, NETWORK_WAIT_MS } from '../domain/pipeline';
import type { NodeView } from '../domain/placement';
import {
  type EnvironmentOnServer,
  type ServerNetwork,
  serverNetwork,
} from '../domain/private-addresses';
import { routedBlock } from '../domain/private-network-set';

import { PIPELINE_STORE, type PipelineStore, type PlacementReading } from './ports';
import { PrivateAddresses } from './private-addresses';

/** An application or a managed database, which takes a network of its environment. */
export interface Workload {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

/**
 * The network the containers of an application or a database take on each server (ADR 0034): its
 * environment's routed network where `serverNetwork` says so, its plain one otherwise. Every
 * method runs inside the caller's tenant transaction.
 */
@Injectable()
export class WorkloadNetworks {
  constructor(
    @Inject(PIPELINE_STORE) private readonly store: PipelineStore,
    private readonly addresses: PrivateAddresses,
    @Inject(CONTAINER_POOL) private readonly pool: string,
  ) {}

  /**
   * By node id, while the container pool is on and the agent takes the environment's zone: without
   * either, or on a server left out, the plain network.
   */
  async choose(
    workload: Workload,
    nodes: readonly NodeView[],
  ): Promise<ReadonlyMap<string, ServerNetwork>> {
    // A slug the agent would not take leaves the environment on its plain networks.
    if (!this.pool || !(await this.store.zone(workload.environmentId))) return new Map();
    const on = await this.store.environmentNetworks(
      workload.organizationId,
      workload.environmentId,
      workload.id,
    );
    return this.onServers(nodes, on);
  }

  /** The same for each application of an environment, from one reading of it. */
  async chooser(
    environmentId: string,
    nodes: readonly NodeView[],
    reading: Pick<PlacementReading, 'networks'>,
  ): Promise<(applicationId: string) => ReadonlyMap<string, ServerNetwork>> {
    if (!this.pool || !(await this.store.zone(environmentId))) return () => new Map();
    return (applicationId) => this.onServers(nodes, reading.networks(applicationId));
  }

  private onServers(
    nodes: readonly NodeView[],
    on: ReadonlyMap<string, EnvironmentOnServer>,
  ): ReadonlyMap<string, ServerNetwork> {
    return new Map(
      nodes.map((node) => [node.id, serverNetwork(routedBlock(node, this.pool), on.get(node.id))]),
    );
  }

  /**
   * Gives each allocation placed where its environment's routed network runs the environment's /27
   * on that server and an address in it; the others keep their plain network. Placement counted
   * the addresses left, so this is refused only if a /27 or the addresses of a server were taken
   * since, which the organization's lock prevents.
   */
  async give(
    workload: Workload,
    allocations: readonly { readonly id: string; readonly nodeId: string }[],
    networks: ReadonlyMap<string, ServerNetwork>,
  ): Promise<void> {
    const { organizationId, projectId, environmentId } = workload;
    for (const { id: allocationId, nodeId } of allocations) {
      const network = networks.get(nodeId);
      if (network?.kind !== 'routed') continue;
      const subnet = await this.addresses.subnetFor({
        organizationId,
        projectId,
        environmentId,
        nodeId,
        block: network.block,
      });
      await this.addresses.addressFor({ organizationId, allocationId, nodeId, subnet });
    }
  }

  /** The address of each of these allocations that has one, on its environment's routed network. */
  async routes(
    allocationIds: readonly string[],
    now: Date,
  ): Promise<ReadonlyMap<string, NonNullable<Allocation['routed']>>> {
    if (!this.pool) return new Map();
    const routes = await this.store.routedAddresses(allocationIds);
    return new Map(
      [...routes].map(([id, route]) => {
        const subnet = environmentSubnetOf(
          containerBlockOf(this.pool, route.wireguardIp),
          route.index,
        );
        return [
          id,
          {
            subnet,
            address: containerAddressOf(subnet, route.host),
            named: route.named,
            waitedOut: now.getTime() - route.givenAt.getTime() > NETWORK_WAIT_MS,
          },
        ];
      }),
    );
  }
}
