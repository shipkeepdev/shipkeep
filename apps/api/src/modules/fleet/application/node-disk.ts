import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { StateReport } from '@shipkeep/proto-ts';

import type { NodeIdentity } from '../domain/node-identity';

import { FLEET_TRANSACTION, type FleetTransaction, NODE_STORE, type NodeStore } from './ports';
import { StateReports } from './state-reports';

/**
 * Keeps each server's disk current (ADR 0038, section 9): its size and its free space, as the agent
 * reads them about every ten minutes, beside the sizes of its volumes. They replace those its facts
 * had from its enrollment, which placement and the pages read. Like a heartbeat, a measurement is
 * not audited.
 */
@Injectable()
export class NodeDisk implements OnModuleInit {
  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly reports: StateReports,
  ) {}

  onModuleInit(): void {
    this.reports.register((identity, report) => this.record(identity, report));
  }

  async record(identity: NodeIdentity, report: StateReport): Promise<void> {
    const total = Number(report.diskBytes);
    const free = Number(report.diskFreeBytes);
    // Zero from an agent that predates it; more free than there is, or an amount that is no disk's,
    // from a tampered one.
    if (total <= 0 || !Number.isSafeInteger(total) || free < 0 || free > total) return;
    const { organizationId, nodeId } = identity;
    await this.transaction.runTenant(organizationId, async () => {
      const node = await this.nodes.findById(organizationId, nodeId);
      if (!node || node.status === 'removed') return;
      // The same measurement comes in every report: nothing is written then.
      if (node.facts['disk_bytes'] === total && node.facts['disk_free_bytes'] === free) return;
      await this.nodes.updateFacts(organizationId, nodeId, {
        ...node.facts,
        disk_bytes: total,
        disk_free_bytes: free,
      });
    });
  }
}
