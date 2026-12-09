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
  type PrivateNetworkSet,
  privateNetworkSetFor,
  privateNetworkSetsSent,
  privateNetworkVersionAhead,
  type SetMember,
  setMembers,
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
      const sets = await this.sets(organizationId, members, 0n);
      const digest = digestOf(sets);
      if (digest === current.digest && highest === current.version) return current.version;
      const version = await this.store.next(organizationId, highest, BigInt(now.getTime()), digest);
      for (const set of sets)
        await this.send(
          organizationId,
          set.nodeId,
          { ...set.set, version },
          `pn:${version.toString()}:${set.nodeId}`,
          now,
        );
      await this.events.publish([
        privateNetworkSetsSent({ organizationId, version, servers: sets.length }),
      ]);
      return version;
    });
  }

  /**
   * A server's Hello, once the version it holds is recorded. A version above the organization's
   * queues a run above it, through its event. Otherwise the server gets the current set, unless
   * one is already on its way to it: at the version it holds too, since a control plane restored
   * from a backup can issue a version again for other sets, and the agent applies a set at its
   * own version.
   */
  hello(identity: NodeIdentity, reported: bigint, now = new Date()): Promise<void> {
    const { organizationId, nodeId } = identity;
    return this.transaction.runTenant(organizationId, async () => {
      if (!this.pool) return;
      await this.store.lock(organizationId);
      const held = plausibleVersion(reported, now);
      const { version: current } = await this.store.current(organizationId);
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
      const set = (await this.sets(organizationId, [member], current, members)).at(0);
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

  /** The set of each server of `to`, at `version`, from what the organization holds now. */
  private async sets(
    organizationId: string,
    to: readonly SetMember[],
    version: bigint,
    members: readonly SetMember[] = to,
  ): Promise<{ nodeId: string; set: PrivateNetworkSet }[]> {
    const subnets = await this.store.subnets(organizationId);
    const addresses = await this.store.addresses(organizationId);
    return to.map((member) => ({
      nodeId: member.id,
      set: privateNetworkSetFor(member, {
        version,
        pool: this.pool,
        members,
        subnets,
        addresses,
      }),
    }));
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
function digestOf(sets: readonly { nodeId: string; set: PrivateNetworkSet }[]): string {
  const canonical = sets.map(({ nodeId, set }) => ({
    nodeId,
    containerPool: set.containerPool,
    block: set.block,
    environments: set.environments,
  }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}
