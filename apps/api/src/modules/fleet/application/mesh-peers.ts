import { create } from '@bufbuild/protobuf';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { SYSTEM_ACTOR } from '@shipkeep/domain';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ConfigurePeersSchema, type WireGuardPeerSeen } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  nodePeerListVersionAhead,
  nodePeerListVersionChanged,
  nodeWireguardAddressReleased,
  nodeWireguardEndpointSeen,
  wireguardPeersSent,
} from '../domain/events';
import type { NodeRecord } from '../domain/node';
import type { NodeIdentity } from '../domain/node-identity';
import { canonicalIpAddress } from '../domain/node-address';
import {
  type MeshMember,
  meshMembers,
  peerSetFor,
  plausibleVersion,
  releasableAddresses,
  seenEndpoint,
} from '../domain/peer-set';
import { isPublicAddress } from '../../../platform/net/public-address';

import { AgentActions } from './agent-actions';
import {
  AGENT_ACTION_STORE,
  type AgentActionStore,
  CONTAINER_POOL,
  FLEET_TRANSACTION,
  type FleetTransaction,
  MESH_STORE,
  type MeshStore,
  NODE_STORE,
  type NodeStore,
} from './ports';
import { StateReports } from './state-reports';

/** A handshake older than this says nothing of where a server is now (ADR 0033). */
const SEEN_WITHIN_MS = 3 * 60_000;
/** A /24 holds 254 servers: a report never names more peers. */
const MAX_SEEN_PEERS = 253;

/** How long a peer set waits for its server; one that missed it gets the current set on its Hello. */
export const PEER_SET_LIFETIME_MS = 60 * 60_000;

/** The idempotency keys of peer sets: `wg:<version>:<node>`, and a suffix for a Hello's. */
export const PEER_SET_KEY = /^wg:\d+:/;

/**
 * Sends each server of an organization's WireGuard mesh its peer set (ADR 0033). A change of the
 * mesh's servers sends every one of them the set at the next version; a server gets the current
 * set when it connects. The version only grows: a server that holds a higher one, after a restore
 * of the control plane, makes it continue above.
 */
@Injectable()
export class MeshPeers implements OnModuleInit {
  private readonly logger = new Logger(MeshPeers.name);

  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(MESH_STORE) private readonly meshes: MeshStore,
    @Inject(AGENT_ACTION_STORE) private readonly actionStore: AgentActionStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly actions: AgentActions,
    private readonly events: DomainEventBus,
    private readonly reports: StateReports,
    @Inject(CONTAINER_POOL) private readonly containerPool: string,
  ) {}

  onModuleInit(): void {
    // A server's state reports say which set it holds once it applied one, without reconnecting.
    this.reports.register(async (identity, report) => {
      await this.observe(identity, report.peerListVersion);
      await this.discover(identity, report.wireguardPeers);
    });
  }

  /**
   * Sends every server of the organization's mesh its set at the next version: above `above`, and
   * above the highest version a server of the mesh says it holds, after a restore.
   */
  sync(organizationId: string, above = 0n, now = new Date()): Promise<bigint> {
    return this.transaction.runTenant(organizationId, async () => {
      // Before the servers are read: a change takes the same lock before it queues its run.
      await this.meshes.lock(organizationId);
      const nodes = await this.allNodes(organizationId);
      const members = meshMembers(nodes);
      const ids = new Set(members.map((member) => member.id));
      let highest = above;
      for (const node of nodes) {
        const held = plausibleVersion(node.peerListVersion ?? 0n, now);
        if (ids.has(node.id) && held > highest) highest = held;
      }
      const version = await this.meshes.next(organizationId, highest, BigInt(now.getTime()));
      // The removed nodes this set is the first to leave out: their addresses wait for it (#604).
      await this.nodes.markDropped(organizationId, version);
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
      // Read again: the nodes this set dropped carry their version now.
      await this.release(organizationId, await this.allNodes(organizationId));
      return version;
    });
  }

  /**
   * A server's Hello: records the version it holds. A higher one than the organization's queues a
   * run that sends every server a set above it. Otherwise the server gets the current set, unless
   * a set is already on its way to it: at the version it holds too, since a control plane restored
   * from a snapshot can issue a version again for another set (ADR 0033), and the agent applies a
   * set at its own version.
   */
  async hello(identity: NodeIdentity, reported: bigint, now = new Date()): Promise<void> {
    const { organizationId, nodeId } = identity;
    await this.transaction.runTenant(organizationId, async () => {
      const { held, current } = await this.record(identity, reported, now, true);
      if (held > current || current === 0n) return;
      const members = meshMembers(await this.allNodes(organizationId));
      const member = members.find((candidate) => candidate.id === nodeId);
      if (!member) return;
      const waiting = await this.actionStore.deliverable(organizationId, nodeId, now);
      if (waiting.some((action) => action.kind === 'configurePeers')) return;
      const key = `wg:${current.toString()}:${nodeId}:${String(now.getTime())}`;
      await this.send(organizationId, member, members, current, key, now);
    });
  }

  /** A state report: records the version the server holds. */
  async observe(identity: NodeIdentity, reported: bigint, now = new Date()): Promise<void> {
    await this.transaction.runTenant(identity.organizationId, () =>
      this.record(identity, reported, now, false),
    );
  }

  /**
   * Endpoint discovery (ADR 0033): where a server with a public address heard each peer from,
   * recorded for the peers that have none of their own, so that the other servers, behind NATs
   * too, reach them there. Only a recent handshake, from a member, at a globally routable address
   * counts; a change is audited and sends new sets.
   */
  discover(
    identity: NodeIdentity,
    peers: readonly WireGuardPeerSeen[],
    now = new Date(),
  ): Promise<void> {
    const { organizationId, nodeId } = identity;
    if (peers.length === 0) return Promise.resolve();
    return this.transaction.runTenant(organizationId, async () => {
      // Before a member's row is read or written, as a run does: a run holds the mesh lock while it
      // locks rows, so taking a row first and the lock after could deadlock with it.
      await this.meshes.lock(organizationId);
      const nodes = await this.allNodes(organizationId);
      const members = meshMembers(nodes);
      const observer = members.find((member) => member.id === nodeId);
      // A server behind a NAT sees its peers through its own NAT: only a public one is a reference.
      if (!observer || observer.publicAddresses.length === 0) return;
      const byKey = new Map(members.map((member) => [member.publicKey, member]));
      const seen = [];
      for (const peer of peers.slice(0, MAX_SEEN_PEERS)) {
        const member = byKey.get(peer.publicKey);
        const handshake = peer.lastHandshake ? timestampDate(peer.lastHandshake) : undefined;
        const endpoint = seenEndpoint(peer.endpoint, canonicalIpAddress, isPublicAddress);
        if (
          !member ||
          member.id === nodeId ||
          member.publicAddresses.length > 0 ||
          !endpoint ||
          !handshake ||
          // A timestamp beyond what a date holds makes an invalid date, whose age compares false.
          !Number.isFinite(handshake.getTime()) ||
          Math.abs(now.getTime() - handshake.getTime()) > SEEN_WITHIN_MS
        )
          continue;
        if (await this.nodes.setSeenEndpoint(organizationId, member.id, endpoint, now))
          seen.push(
            nodeWireguardEndpointSeen({
              organizationId,
              nodeId: member.id,
              endpoint,
              observerId: nodeId,
            }),
          );
      }
      if (seen.length > 0) await this.events.publish(seen);
    });
  }

  /**
   * Frees the addresses of removed nodes that every server of the mesh has stopped using (ADR 0033,
   * #604), each audited. A new server may take them from then on.
   */
  private async release(organizationId: string, nodes: readonly NodeRecord[]): Promise<void> {
    if (!nodes.some((node) => node.status === 'removed' && node.wireguardIp && node.droppedVersion))
      return;
    const current = await this.meshes.current(organizationId);
    // A version counts only if this control plane sent the server a set at it. One a server holds
    // from before a restore was never sent by the restored control plane, and frees nothing, even
    // once the versions issued since have passed it.
    const members = new Set(meshMembers(nodes).map((member) => member.id));
    const vouched: NodeRecord[] = [];
    for (const node of nodes) {
      const held = node.peerListVersion ?? 0n;
      const sent =
        !members.has(node.id) ||
        (held > 0n &&
          held <= current &&
          (await this.actionStore.sentPeerSet(organizationId, node.id, held)));
      vouched.push(sent ? node : { ...node, peerListVersion: 0n });
    }
    const released = [];
    for (const { id, address } of releasableAddresses(vouched, current))
      if (await this.nodes.releaseWireGuard(organizationId, id, address))
        released.push(nodeWireguardAddressReleased({ organizationId, nodeId: id, address }));
    if (released.length > 0) await this.events.publish(released);
  }

  /**
   * Records the version a server holds, audited when it changes. One higher than the
   * organization's queues a run above it, through its event: at a Hello, or when a state report
   * changes it. A run that fails is retried by the queue, without waiting for another change.
   */
  private async record(
    identity: NodeIdentity,
    reported: bigint,
    now: Date,
    hello: boolean,
  ): Promise<{ held: bigint; current: bigint }> {
    const { organizationId, nodeId } = identity;
    const held = plausibleVersion(reported, now);
    if (held !== reported)
      this.logger.warn({ organizationId, nodeId }, 'peer set version too far ahead, ignored');
    const changed = await this.nodes.setPeerListVersion(organizationId, nodeId, held);
    // A server that moved to a newer set may have been the last to hold a removed node's address.
    if (changed) await this.release(organizationId, await this.allNodes(organizationId));
    const current = await this.meshes.current(organizationId);
    const events = [];
    if (changed)
      events.push(
        nodePeerListVersionChanged({ organizationId, nodeId, from: changed.from, to: held }),
      );
    if (held > current && (hello || changed))
      events.push(nodePeerListVersionAhead({ organizationId, nodeId, version: held, current }));
    if (events.length > 0) await this.events.publish(events);
    return { held, current };
  }

  private async send(
    organizationId: string,
    member: MeshMember,
    members: readonly MeshMember[],
    version: bigint,
    idempotencyKey: string,
    now: Date,
  ): Promise<void> {
    const set = peerSetFor(member, members, version, this.containerPool);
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
            containerPool: set.containerPool,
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
