import { randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, NotFoundError } from '@shipkeep/domain';

import { CONTROL_PLANE_HOST } from '../../../platform/config/control-plane-host';
import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { DOMAIN_RESOLVER, type DomainResolver } from '../../../platform/net/domain-resolver';
import { isPublicAddress } from '../../../platform/net/public-address';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { nodeApplicationDomain } from '../domain/application-domain';
import { runsControlPlane } from '../domain/control-plane-upgrade';
import { nodeApplicationDomainChanged } from '../domain/events';
import type { NodeRecord } from '../domain/node';
import {
  answersAmong,
  type DnsAnswers,
  dnsAnswers,
  MAX_NODE_PUBLIC_ADDRESSES,
  publicPeerAddress,
} from '../domain/node-address';
import { type AddressReach, type ReachState, serverReach } from '../domain/web-reach';

import { NodeConnections } from './node-connections';
import { FLEET_TRANSACTION, type FleetTransaction, NODE_STORE, type NodeStore } from './ports';
import { WebReach } from './web-reach';

/** Whether names under a domain reach a server: `unknown` when nothing says so either way. */
export type DomainRecordMatch = 'serving' | 'partial' | 'elsewhere' | 'unknown';

export interface DomainRecordCheck extends DnsAnswers {
  /** The name looked up: a random one, which only a wildcard record answers. */
  readonly hostname: string;
  readonly match: DomainRecordMatch;
}

export interface SuggestedAddresses {
  readonly addresses: readonly string[];
  /** Where they come from; null when there is nothing to suggest. */
  readonly source: 'connection' | 'control_plane' | null;
}

/**
 * Whether a server answers from the internet. `not_asked` comes with why: without a declared
 * address there is nothing to ask, and a connection from the control plane to its own machine
 * crosses none of the firewalls in front of it.
 */
export interface NodeReach {
  readonly state: ReachState | 'not_asked';
  readonly reason: 'no_address' | 'control_plane' | null;
  readonly addresses: readonly AddressReach[];
}

/**
 * The domain a server gives its applications an address under, its DNS record, and the public
 * address to suggest for the server (ADR 0039, section 3), and whether that address answers from
 * the internet. Everything needs `node.manage`.
 */
@Injectable()
export class NodeDomains {
  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    @Inject(DOMAIN_RESOLVER) private readonly resolver: DomainResolver,
    @Inject(CONTROL_PLANE_HOST) private readonly controlPlaneHost: string,
    private readonly connections: NodeConnections,
    private readonly web: WebReach,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  /** Sets the domain, or clears it with null. A compare-and-swap, as the public addresses are. */
  set(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
    input: string | null,
  ): Promise<NodeRecord> {
    const domain = input === null ? null : nodeApplicationDomain(input, this.controlPlaneHost);
    return this.managed(context, organizationId, nodeId, async (node) => {
      const previous = node.applicationDomain ?? null;
      if (previous === domain) return node;
      const updated = await this.nodes.setApplicationDomain(
        organizationId,
        nodeId,
        previous,
        domain,
      );
      if (!updated)
        throw new ConflictError(
          'node_application_domain_changed',
          'The domain of this server changed meanwhile; reload it and retry.',
        );
      await this.events.publish([
        nodeApplicationDomainChanged({
          organizationId,
          nodeId,
          name: node.name,
          domain,
          previous,
          actor: resourceActor(context),
        }),
      ]);
      return updated;
    });
  }

  /**
   * Looks up a random name under the domain, saved or not, and says whether it reaches the server.
   * It never connects to the answers, and private ones are counted, not shown.
   */
  async check(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
    input: string,
  ): Promise<DomainRecordCheck> {
    const domain = nodeApplicationDomain(input, this.controlPlaneHost);
    const { publicAddresses } = await this.managed(context, organizationId, nodeId, (node) =>
      Promise.resolve(node),
    );
    const hostname = `check-${randomBytes(6).toString('hex')}.${domain}`;
    const answers = await this.resolver.addresses(hostname);
    return {
      hostname,
      ...dnsAnswers(answers, isPublicAddress),
      match: recordMatch(answers, publicAddresses),
    };
  }

  /** What an administrator may declare as the server's public address: suggested, never stored. */
  async suggestAddresses(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
  ): Promise<SuggestedAddresses> {
    const node = await this.managed(context, organizationId, nodeId, (found) =>
      Promise.resolve(found),
    );
    const peer = publicPeerAddress(this.connections.addressOf(nodeId), isPublicAddress);
    if (peer) return { addresses: [peer], source: 'connection' };
    if (!runsControlPlane(node.facts)) return { addresses: [], source: null };
    // On the control plane's own machine the agent connects from inside: its name says where it is.
    const answers = (await this.resolver.addresses(this.controlPlaneHost)) ?? [];
    const known = answers.flatMap((answer) => publicPeerAddress(answer, isPublicAddress) ?? []);
    const addresses = [...new Set(known)].slice(0, MAX_NODE_PUBLIC_ADDRESSES);
    return { addresses, source: addresses.length ? 'control_plane' : null };
  }

  /** Asks the server's declared addresses, from the control plane, for the ports of the web (#973). */
  async reach(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
  ): Promise<NodeReach> {
    const node = await this.managed(context, organizationId, nodeId, (found) =>
      Promise.resolve(found),
    );
    if (runsControlPlane(node.facts))
      return { state: 'not_asked', reason: 'control_plane', addresses: [] };
    if (!node.publicAddresses.length)
      return { state: 'not_asked', reason: 'no_address', addresses: [] };
    const addresses = await this.web.of(node.publicAddresses);
    return { state: serverReach(addresses), reason: null, addresses };
  }

  private managed<T>(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
    work: (node: NodeRecord) => Promise<T>,
  ): Promise<T> {
    const target = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'node.manage', target);
        return this.transaction.runTenant(organizationId, async () => {
          const node = await this.nodes.findById(organizationId, nodeId);
          if (!node || node.status === 'removed') throw new NotFoundError('resource');
          return work(node);
        });
      },
      { permission: 'node.manage', target },
    );
  }
}

function recordMatch(
  answers: readonly string[] | undefined,
  declared: readonly string[],
): DomainRecordMatch {
  if (!answers) return 'unknown';
  if (!answers.length) return 'elsewhere';
  // Without a declared address there is nothing to compare the answers with.
  if (!declared.length) return 'unknown';
  const matched = answersAmong(answers, declared);
  if (matched === answers.length) return 'serving';
  return matched ? 'partial' : 'elsewhere';
}
