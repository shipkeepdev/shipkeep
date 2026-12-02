import { create } from '@bufbuild/protobuf';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { SYSTEM_ACTOR } from '@shipkeep/domain';
import { ConfigurePeersSchema } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { wireguardPeersSent } from '../domain/events';
import type { NodeRecord } from '../domain/node';
import type { NodeIdentity } from '../domain/node-identity';
import { type MeshMember, meshMembers, peerSetFor } from '../domain/peer-set';

import { AgentActions } from './agent-actions';
import {
  AGENT_ACTION_STORE,
  type AgentActionStore,
  FLEET_TRANSACTION,
  type FleetTransaction,
  MESH_STORE,
  type MeshStore,
  NODE_STORE,
  type NodeStore,
} from './ports';
import { StateReports } from './state-reports';

/** How long a peer set waits for its server; one that missed it gets the current set on its Hello. */
export const PEER_SET_LIFETIME_MS = 60 * 60_000;

/** The idempotency keys of peer sets: `wg:<version>:<node>`, and a suffix for a Hello's. */
export const PEER_SET_KEY = /^wg:\d+:/;

/**
 * Sends each server of an organization's WireGuard mesh its peer set (ADR 0033). A change of the
 * mesh's servers sends every one of them the set at the next version; a server gets the current
 * set when it connects. The version only grows: a server that
 * holds a higher one, after a restore of the control plane, makes it continue above.
 */
@Injectable()
export class MeshPeers implements OnModuleInit {
  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(MESH_STORE) private readonly meshes: MeshStore,
    @Inject(AGENT_ACTION_STORE) private readonly actionStore: AgentActionStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly actions: AgentActions,
    private readonly events: DomainEventBus,
    private readonly reports: StateReports,
  ) {}

  onModuleInit(): void {
    // A server's state reports say which set it holds once it applied one, without reconnecting.
    this.reports.register((identity, report) => this.observe(identity, report.peerListVersion));
  }

  /** Sends every server of the organization's mesh its set at the next version, above `above`. */
  sync(organizationId: string, above = 0n, now = new Date()): Promise<bigint> {
    return this.transaction.runTenant(organizationId, async () => {
      const version = await this.meshes.next(organizationId, above, BigInt(now.getTime()));
      const members = meshMembers(await this.allNodes(organizationId));
      for (const member of members)
        await this.send(
          organizationId,
          member,
          members,
          version,
          `wg:${version.toString()}:${member.id}`,
          now,
        );
      await this.events.publish([
        wireguardPeersSent({ organizationId, version, servers: members.length }),
      ]);
      return version;
    });
  }

  /**
   * A server's Hello: records the version it holds. A higher one than the organization's makes
   * every server get a set above it. Otherwise the server gets the current set, unless a set is
   * already on its way to it: at the version it holds too, since a control plane restored from a
   * snapshot can issue a version again for another set (ADR 0033), and the agent applies a set at
   * its own version.
   */
  async hello(identity: NodeIdentity, held: bigint, now = new Date()): Promise<void> {
    const { organizationId, nodeId } = identity;
    const above = await this.transaction.runTenant(organizationId, async () => {
      await this.nodes.setPeerListVersion(organizationId, nodeId, held);
      const current = await this.meshes.current(organizationId);
      if (held > current) return held;
      if (current === 0n) return undefined;
      const members = meshMembers(await this.allNodes(organizationId));
      const member = members.find((candidate) => candidate.id === nodeId);
      if (!member) return undefined;
      const waiting = await this.actionStore.deliverable(organizationId, nodeId, now);
      if (waiting.some((action) => action.kind === 'configurePeers')) return undefined;
      const key = `wg:${current.toString()}:${nodeId}:${String(now.getTime())}`;
      await this.send(organizationId, member, members, current, key, now);
      return undefined;
    });
    if (above !== undefined) await this.sync(organizationId, above, now);
  }

  /** A state report: records the version the server holds. */
  observe(identity: NodeIdentity, held: bigint): Promise<void> {
    return this.transaction.runTenant(identity.organizationId, () =>
      this.nodes.setPeerListVersion(identity.organizationId, identity.nodeId, held),
    );
  }

  private async send(
    organizationId: string,
    member: MeshMember,
    members: readonly MeshMember[],
    version: bigint,
    idempotencyKey: string,
    now: Date,
  ): Promise<void> {
    const set = peerSetFor(member, members, version);
    await this.actions.enqueue(
      {
        organizationId,
        nodeId: member.id,
        idempotencyKey,
        action: {
          case: 'configurePeers',
          value: create(ConfigurePeersSchema, {
            version: set.version,
            localAddress: set.localAddress,
            listenPort: set.listenPort,
            peers: set.peers.map((peer) => ({
              nodeId: peer.nodeId,
              publicKey: peer.publicKey,
              endpoint: peer.endpoint,
              allowedIps: [...peer.allowedIps],
              persistentKeepalive: { seconds: BigInt(peer.keepaliveSeconds) },
            })),
          }),
        },
        deadline: new Date(now.getTime() + PEER_SET_LIFETIME_MS),
        actor: SYSTEM_ACTOR,
      },
      now,
    );
  }

  /** Every node of the organization, removed ones included, page by page. */
  private async allNodes(organizationId: string): Promise<NodeRecord[]> {
    const all: NodeRecord[] = [];
    let before: string | undefined;
    for (;;) {
      const page = await this.nodes.list(organizationId, before);
      all.push(...page);
      const last = page.at(-1);
      if (page.length < 100 || !last) return all;
      before = last.id;
    }
  }
}
