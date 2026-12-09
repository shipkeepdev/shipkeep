import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { nodePrivateNetworkReported } from '../domain/events';
import type { NodeIdentity } from '../domain/node-identity';
import { plausibleVersion } from '../domain/peer-set';
import { agentReportsPrivateNetwork, recordedUnready } from '../domain/private-network';

import { FLEET_TRANSACTION, type FleetTransaction, NODE_STORE, type NodeStore } from './ports';
import { StateReports } from './state-reports';

/**
 * Records what each server says of its private network (ADR 0034), from its Hello and its state
 * reports: the version of the private network set it applied, which frees what it no longer
 * names once every server holds it, and why it cannot serve a routed network yet, which keeps
 * routed networks off it. A change is audited.
 */
@Injectable()
export class PrivateNetworkReports implements OnModuleInit {
  private readonly logger = new Logger(PrivateNetworkReports.name);

  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly events: DomainEventBus,
    private readonly reports: StateReports,
  ) {}

  onModuleInit(): void {
    // A report it cannot record leaves the node connected: the next one, 30 seconds later, says it
    // again. The failure is logged here, outside record's transaction, which has rolled back.
    this.reports.register(async (identity, report) => {
      try {
        await this.record(identity, report.privateNetworkVersion, report.privateNetworkUnready);
      } catch (error) {
        this.logger.warn(
          { organizationId: identity.organizationId, nodeId: identity.nodeId },
          `private network report not recorded: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    });
  }

  /**
   * Records a report. A version further ahead than the clock allows counts as none, as for peer
   * sets: versions follow the clock, so no control plane issued it.
   */
  record(
    identity: NodeIdentity,
    reported: bigint,
    unready: string,
    now = new Date(),
  ): Promise<void> {
    const { organizationId, nodeId } = identity;
    return this.transaction.runTenant(organizationId, async () => {
      const version = plausibleVersion(reported, now);
      if (version !== reported)
        this.logger.warn(
          { organizationId, nodeId },
          'private network set version too far ahead, ignored',
        );
      // An agent that predates the reports leaves the fields unset: it has said nothing, and is
      // never taken as able to serve a routed network.
      const node = await this.nodes.findById(organizationId, nodeId);
      if (!node) return;
      const reason = agentReportsPrivateNetwork(node.facts['agent_version'])
        ? recordedUnready(unready)
        : null;
      const before = await this.nodes.setPrivateNetworkReport(
        organizationId,
        nodeId,
        version,
        reason,
      );
      if (before)
        await this.events.publish([
          nodePrivateNetworkReported({
            organizationId,
            nodeId,
            from: before,
            to: { version, unready: reason },
          }),
        ]);
    });
  }
}
