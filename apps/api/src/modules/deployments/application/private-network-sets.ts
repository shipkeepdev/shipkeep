import { createHash } from 'node:crypto';

import { create } from '@bufbuild/protobuf';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { SYSTEM_ACTOR } from '@shipkeep/domain';
import { type ConfigurePrivateNetwork, ConfigurePrivateNetworkSchema } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { CONTAINER_POOL } from '../../fleet/application/ports';
import type { NodeIdentity } from '../../fleet/domain/node-identity';
import { plausibleVersion } from '../../fleet/domain/peer-set';
import {
  containerAddressOf,
  containerBlockOf,
  environmentSubnetOf,
} from '../../fleet/domain/wireguard';
import { privateAddressFreed, privateAddressReleased } from '../domain/private-addresses';
import {
  type AddressKey,
  freeableUpTo,
  leavingRows,
  type PrivateNetworkSet,
  privateNetworkSetFor,
  privateNetworkSetsSent,
  privateNetworkVersionAhead,
  type SetMember,
  type SetNode,
  setMembers,
  type SubnetKey,
} from '../domain/private-network-set';

import {
  ACTION_QUEUE,
  type ActionQueue,
  DEPLOYMENT_TRANSACTION,
  type DeploymentTransaction,
  PRIVATE_NETWORK_STORE,
  type PrivateNetworkStore,
} from './ports';

/** How long a set waits for its server; one that missed it gets the current set at its Hello. */
export const PRIVATE_NETWORK_SET_LIFETIME_MS = 60 * 60_000;

/** How many times a server is sent the set of one version that it did not apply. */
export const MAX_SET_ATTEMPTS = 3;

/** The agent action of a set. */
export function configurePrivateNetwork(set: PrivateNetworkSet): ConfigurePrivateNetwork {
  return create(ConfigurePrivateNetworkSchema, {
    version: set.version,
    containerPool: set.containerPool,
    block: set.block,
    environments: set.environments.map((environment) => ({
      network: environment.network,
      subnet: environment.subnet,
      zone: environment.zone,
      remoteSubnets: [...environment.remoteSubnets],
      names: environment.names.map((name) => ({
        label: name.label,
        addresses: [...name.addresses],
      })),
      upstreams: [],
    })),
  });
}

/**
 * Sends each server of an organization its private network set (ADR 0034): what its environments
 * route, pair in the firewall and name. A run sends every server the set at a new version, only
 * when the sets differ from those last sent or a server holds a version above the
 * organization's; a server gets the current set at its Hello. The version only grows, and follows
 * the clock as the peer sets' does.
 */
@Injectable()
export class PrivateNetworkSets {
  private readonly logger = new Logger(PrivateNetworkSets.name);

  constructor(
    @Inject(PRIVATE_NETWORK_STORE) private readonly store: PrivateNetworkStore,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    @Inject(ACTION_QUEUE) private readonly actions: ActionQueue,
    private readonly events: DomainEventBus,
    @Inject(CONTAINER_POOL) private readonly pool: string,
  ) {}

  /**
   * Sends every server its set at the next version when they changed, or when a server holds a
   * version above the organization's. Returns the version the servers should hold, 0 while the
   * private network is off or no set was ever sent.
   */
  sync(organizationId: string, now = new Date()): Promise<bigint> {
    return this.transaction.runTenant(organizationId, async () => {
      // Before anything is read: a placement or a change takes the same lock before it queues
      // its run, so a run that read before it committed is followed by one that reads after.
      await this.store.lock(organizationId);
      const current = await this.store.current(organizationId);
      if (!this.pool) return current.version;
      return this.run(organizationId, current, now);
    });
  }

  /**
   * One run, under the organization's lock: sends every server its set at a new version when the
   * sets changed, something leaves, or a server holds a higher version. Otherwise sends again, at
   * most MAX_SET_ATTEMPTS times a version, a set that its server did not apply.
   */
  private async run(
    organizationId: string,
    current: { version: bigint; digest: string | null },
    now: Date,
  ): Promise<bigint> {
    const nodes = await this.store.nodes(organizationId);
    const members = setMembers(nodes);
    const ids = new Set(members.map((member) => member.id));
    let highest = current.version;
    for (const node of nodes) {
      const held = plausibleVersion(node.held, now);
      if (ids.has(node.id) && held > highest) highest = held;
    }
    // No server takes a set: nothing to send, and no version spent on it.
    if (members.length === 0) return current.version;
    const { sets, leaving } = await this.sets(organizationId, members, 0n);
    const digest = digestOf(sets);
    const releasing = leaving.subnets.length > 0 || leaving.addresses.length > 0;
    if (!releasing && digest === current.digest && highest === current.version) {
      await this.retry(organizationId, nodes, sets, current.version, now);
      await this.free(organizationId, nodes, members, current.version, now);
      return current.version;
    }
    const version = await this.store.next(organizationId, highest, BigInt(now.getTime()), digest);
    // What left is named by none of the sets at this version: it waits for every server to
    // hold one of them before it is given again.
    await this.store.release(organizationId, version, leaving);
    const blocks = this.blocks(nodes);
    await this.events.publish([
      ...leaving.subnets.map((row) =>
        privateAddressReleased({
          organizationId,
          nodeId: row.nodeId,
          kind: 'environment_subnet',
          text: subnetText(blocks, row),
          version,
        }),
      ),
      ...leaving.addresses.map((row) =>
        privateAddressReleased({
          organizationId,
          nodeId: row.nodeId,
          kind: 'container_address',
          text: addressText(blocks, row),
          version,
        }),
      ),
    ]);
    for (const set of sets)
      await this.send(
        organizationId,
        set.nodeId,
        { ...set.set, version },
        `pn:${version.toString()}:${set.nodeId}`,
        now,
      );
    // The /27s these sets name for the first time: a deployment waits for their servers to hold
    // this version before it creates their networks.
    await this.store.named(
      organizationId,
      version,
      sets.flatMap(({ nodeId, set }) =>
        set.environments.map((environment) => ({
          nodeId,
          index: environment.index,
        })),
      ),
    );
    await this.events.publish([
      privateNetworkSetsSent({ organizationId, version, servers: sets.length }),
    ]);
    await this.free(organizationId, nodes, members, version, now);
    return version;
  }

  /**
   * Sends again the current set to a server whose last one at this version ended without being
   * applied (refused, expired before it arrived), as the agent's SPEC says the control plane does.
   * The sets are those last sent, so the content is the same. At most MAX_SET_ATTEMPTS a version:
   * an agent that keeps refusing is not sent it in a loop, and a deployment that waits for it
   * ends at its own deadline.
   */
  private async retry(
    organizationId: string,
    nodes: readonly SetNode[],
    sets: readonly { nodeId: string; set: PrivateNetworkSet }[],
    version: bigint,
    now: Date,
  ): Promise<void> {
    if (version === 0n) return;
    const held = new Map(nodes.map((node) => [node.id, plausibleVersion(node.held, now)]));
    for (const { nodeId, set } of sets) {
      if ((held.get(nodeId) ?? 0n) >= version) continue;
      const attempts = await this.store.attempts(organizationId, nodeId, version);
      if (!attempts.lastUnapplied || attempts.count >= MAX_SET_ATTEMPTS) continue;
      await this.send(
        organizationId,
        nodeId,
        { ...set, version },
        `pn:${version.toString()}:${nodeId}:${String(now.getTime())}`,
        now,
      );
    }
  }

  /**
   * Deletes what was released at a version every server taking sets holds, each audited: a /27
   * or an address given from then on can name nothing a server still routes or names. A server
   * counts only for a version this control plane sent it: one it holds from before a restore
   * frees nothing, even once the versions issued since have passed it.
   */
  private async free(
    organizationId: string,
    nodes: readonly SetNode[],
    members: readonly SetMember[],
    current: bigint,
    now: Date,
  ): Promise<void> {
    // Only the servers taking sets count (freeableUpTo): a version counts once this control
    // plane sent it, which also leaves out 0 and any version above its own.
    const vouched = new Map<string, bigint>();
    for (const node of nodes) {
      const held = plausibleVersion(node.held, now);
      if (await this.store.sent(organizationId, node.id, held)) vouched.set(node.id, held);
    }
    const upTo = freeableUpTo(members, vouched, current);
    if (upTo === 0n) return;
    const freed = await this.store.free(organizationId, upTo);
    if (freed.subnets.length === 0 && freed.addresses.length === 0) return;
    const blocks = this.blocks(nodes);
    await this.events.publish([
      ...freed.addresses.map((row) =>
        privateAddressFreed({
          organizationId,
          nodeId: row.nodeId,
          kind: 'container_address',
          text: addressText(blocks, row),
        }),
      ),
      ...freed.subnets.map((row) =>
        privateAddressFreed({
          organizationId,
          nodeId: row.nodeId,
          kind: 'environment_subnet',
          text: subnetText(blocks, row),
        }),
      ),
    ]);
  }

  /** Each node's container block, from its WireGuard address. */
  private blocks(nodes: readonly SetNode[]): Map<string, string> {
    return new Map(
      nodes.flatMap((node) =>
        node.wireguardIp ? [[node.id, containerBlockOf(this.pool, node.wireguardIp)]] : [],
      ),
    );
  }

  /**
   * A server's Hello, once the version it holds is recorded. A version above the organization's
   * queues a run above it, through its event. Otherwise the server gets the current set, unless
   * one is already on its way to it: at the version it holds too, since a control plane restored
   * from a backup can issue a version again for other sets, and the agent applies a set at its
   * own version. When the tables no longer give the sets sent at that version, as while a run
   * waits in the queue, it runs one at once instead: a set sent at a version is always the one
   * the run of that version sent, which a later run with the same sets does not send again.
   */
  hello(identity: NodeIdentity, reported: bigint, now = new Date()): Promise<void> {
    const { organizationId, nodeId } = identity;
    return this.transaction.runTenant(organizationId, async () => {
      if (!this.pool) return;
      await this.store.lock(organizationId);
      const held = plausibleVersion(reported, now);
      const recorded = await this.store.current(organizationId);
      const current = recorded.version;
      const members = setMembers(await this.store.nodes(organizationId));
      const member = members.find((candidate) => candidate.id === nodeId);
      if (!member) return;
      if (held > current) {
        await this.events.publish([
          privateNetworkVersionAhead({ organizationId, nodeId, version: held, current }),
        ]);
        return;
      }
      if (current === 0n || (await this.store.waiting(organizationId, nodeId, now))) return;
      const { sets } = await this.sets(organizationId, members, current);
      if (digestOf(sets) !== recorded.digest) {
        await this.run(organizationId, recorded, now);
        return;
      }
      const set = sets.find((candidate) => candidate.nodeId === nodeId);
      if (!set) return;
      await this.send(
        organizationId,
        nodeId,
        set.set,
        `pn:${current.toString()}:${nodeId}:${String(now.getTime())}`,
        now,
      );
    });
  }

  /**
   * The set of each server of `to`, at `version`, from what the organization holds now, without
   * what leaves at this set, and what leaves.
   */
  private async sets(
    organizationId: string,
    to: readonly SetMember[],
    version: bigint,
    members: readonly SetMember[] = to,
  ): Promise<{
    sets: { nodeId: string; set: PrivateNetworkSet }[];
    leaving: { subnets: SubnetKey[]; addresses: AddressKey[] };
  }> {
    const subnets = await this.store.subnets(organizationId);
    const addresses = await this.store.addresses(organizationId);
    const leaving = leavingRows({
      subnets,
      addresses,
      orphans: await this.store.orphanSubnets(organizationId),
      placed: await this.store.placed(organizationId),
    });
    // A leaving address names nothing already: only a placed replica serves.
    const left = new Set(leaving.subnets.map((row) => `${row.nodeId}/${String(row.index)}`));
    const live = {
      subnets: subnets.filter((row) => !left.has(`${row.nodeId}/${String(row.index)}`)),
      addresses,
    };
    return {
      leaving,
      sets: to.map((member) => ({
        nodeId: member.id,
        set: privateNetworkSetFor(member, { version, pool: this.pool, members, ...live }),
      })),
    };
  }

  private async send(
    organizationId: string,
    nodeId: string,
    set: PrivateNetworkSet,
    idempotencyKey: string,
    now: Date,
  ): Promise<void> {
    await this.actions.enqueue({
      organizationId,
      nodeId,
      idempotencyKey,
      action: { case: 'configurePrivateNetwork', value: configurePrivateNetwork(set) },
      deadline: new Date(now.getTime() + PRIVATE_NETWORK_SET_LIFETIME_MS),
      actor: SYSTEM_ACTOR,
    });
    this.logger.debug({ organizationId, nodeId, version: set.version.toString() }, 'set queued');
  }
}

/** SHA-256 of the sets in a fixed order, their version left out: the same sets, the same digest. */
function subnetText(blocks: ReadonlyMap<string, string>, row: SubnetKey): string | null {
  const block = blocks.get(row.nodeId);
  return block === undefined ? null : environmentSubnetOf(block, row.index);
}

function addressText(blocks: ReadonlyMap<string, string>, row: AddressKey): string | null {
  const subnet = subnetText(blocks, row);
  return subnet === null ? null : containerAddressOf(subnet, row.host);
}

function digestOf(sets: readonly { nodeId: string; set: PrivateNetworkSet }[]): string {
  const canonical = sets.map(({ nodeId, set }) => ({
    nodeId,
    containerPool: set.containerPool,
    block: set.block,
    environments: set.environments,
  }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
