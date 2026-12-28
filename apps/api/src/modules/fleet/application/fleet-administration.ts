import { Inject, Injectable } from '@nestjs/common';
import { type Actor, ConflictError, NotFoundError, type Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { isPublicAddress } from '../../../platform/net/public-address';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { runsControlPlane } from '../domain/control-plane-upgrade';
import { nodePublicAddressesChanged, nodeRemoved, nodeRenamed } from '../domain/events';
import { assertNodeName, type NodeRecord, observedStatus } from '../domain/node';
import { nodePublicAddresses, samePublicAddresses } from '../domain/node-address';
import type { ReadoptionRequest } from '../domain/node-readoption';
import { namesEveryVolume, type NodeVolume, nodeHoldsVolumes } from '../domain/node-volumes';

import { IssueJoinToken, type IssueJoinTokenResult } from './issue-join-token';
import { NodeNames } from './node-names';
import { FLEET_TRANSACTION, type FleetTransaction, NODE_STORE, type NodeStore } from './ports';
import { NodeReadoptions } from './readopt-node';

/**
 * Organization administration of the fleet over HTTP (PLAN M2.7a). Every operation requires live
 * `node.manage` on the organization; issuing an enrollment credential also requires the caller's
 * password and configured second factor.
 */
@Injectable()
export class FleetAdministration {
  constructor(
    private readonly issue: IssueJoinToken,
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly confirmations: ConfirmationVerifier,
    private readonly events: DomainEventBus,
    private readonly readoptions: NodeReadoptions,
    private readonly names: NodeNames,
  ) {}

  /**
   * Removes a node (SPEC 7, destructive): needs `node.manage` and a confirmation token for this
   * exact node, spent in the same transaction. The node's certificates are revoked, so its
   * gateway stream closes at the next credential check. The data of its volumes stays on its disk,
   * out of reach: `volumes` names each of them, or the removal is refused with their names
   * (ADR 0038, section 8).
   */
  removeNode(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
    confirmation: Secret,
    volumes: readonly string[] = [],
    now = new Date(),
  ): Promise<void> {
    const target = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'node.manage', target);
        await this.transaction.runTenant(organizationId, async () => {
          const node = await this.nodes.findById(organizationId, nodeId);
          if (!node || node.status === 'removed') throw new NotFoundError('resource');
          // Its agent upgrades the control plane, and on a single machine runs its applications too:
          // without it, the control plane would never be upgraded from here again. One that has been
          // silent past its lease is let go: after a restore on another machine, it is the lost one.
          if (runsControlPlane(node.facts) && observedStatus(node, now) !== 'down')
            throw new ConflictError(
              'node_runs_control_plane',
              `${node.name} runs the control plane, and its agent is connected: it upgrades the control plane. A machine that no longer runs it can be removed once its agent has been silent for a minute.`,
            );
          const held = await this.nodes.volumes(organizationId, nodeId);
          if (!namesEveryVolume(held, volumes)) throw nodeHoldsVolumes(node.name, held);
          const confirmationId = await this.confirmations.consume(
            confirmation,
            { organizationId, action: 'node.remove', target: nodeId },
            context.userId,
            now,
          );
          if (!(await this.nodes.remove(organizationId, nodeId, now)))
            throw new NotFoundError('resource');
          await this.events.publish([
            nodeRemoved({
              organizationId,
              nodeId,
              name: node.name,
              confirmationId,
              volumes: held,
              actor: resourceActor(context),
            }),
          ]);
        });
      },
      { permission: 'node.manage', target },
    );
  }

  /**
   * Removes every server of an organization the operator deletes (ADR 0037, section 8), each as
   * `removeNode` removes one: marked removed, its certificates revoked, audited with `actor`.
   * Nothing on the servers is touched: their applications keep running (rule 10). The operator's
   * command line alone calls it, once the organization's slug was typed again; it joins the
   * caller's tenant transaction, so a refused deletion removes none. Answers those removed.
   */
  removeAllForOperator(
    organizationId: string,
    actor: Actor,
    now = new Date(),
  ): Promise<{ id: string; name: string }[]> {
    return this.transaction.runTenant(organizationId, async () => {
      const removed: { id: string; name: string; volumes: NodeVolume[] }[] = [];
      let before: string | undefined;
      for (;;) {
        const page = await this.nodes.list(organizationId, before);
        if (!page.length) break;
        for (const node of page)
          if (node.status !== 'removed' && (await this.nodes.remove(organizationId, node.id, now)))
            removed.push({
              id: node.id,
              name: node.name,
              volumes: await this.nodes.volumes(organizationId, node.id),
            });
        before = page.at(-1)?.id;
      }
      await this.events.publish(
        removed.map((node) =>
          nodeRemoved({
            organizationId,
            nodeId: node.id,
            name: node.name,
            confirmationId: null,
            volumes: node.volumes,
            actor,
          }),
        ),
      );
      return removed;
    });
  }

  /**
   * Gives a node another name: needs `node.manage`. Only the control plane knows it, so nothing on
   * the server changes. The name of a server on its way in is refused as a taken one is. Saving the
   * same name records nothing.
   */
  renameNode(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
    name: string,
    now = new Date(),
  ): Promise<NodeRecord> {
    assertNodeName(name);
    const target = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'node.manage', target);
        return this.transaction.runTenant(organizationId, async () => {
          const node = await this.nodes.findById(organizationId, nodeId);
          if (!node || node.status === 'removed') throw new NotFoundError('resource');
          if (node.name === name) return node;
          await this.names.hold(organizationId, name, now);
          const updated = await this.nodes.rename(organizationId, nodeId, node.name, name);
          if (!updated) {
            const current = await this.nodes.findById(organizationId, nodeId);
            if (!current || current.status === 'removed') throw new NotFoundError('resource');
            throw new ConflictError(
              'node_name_changed',
              'The name of this server changed meanwhile; reload it and retry.',
            );
          }
          await this.events.publish([
            nodeRenamed({
              organizationId,
              nodeId,
              name,
              previous: node.name,
              actor: resourceActor(context),
            }),
          ]);
          return updated;
        });
      },
      { permission: 'node.manage', target },
    );
  }

  /**
   * Replaces the public addresses an administrator declares for a node (PLAN M3.6b1): needs
   * `node.manage`. Values are validated before any lookup; saving the same list records nothing.
   * The write is a compare-and-swap on the list just read: a concurrent edit answers 409 instead of
   * auditing a stale `previous` list.
   */
  setPublicAddresses(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
    input: readonly unknown[],
  ): Promise<NodeRecord> {
    const addresses = nodePublicAddresses(input, isPublicAddress);
    const target = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'node.manage', target);
        return this.transaction.runTenant(organizationId, async () => {
          const node = await this.nodes.findById(organizationId, nodeId);
          if (!node || node.status === 'removed') throw new NotFoundError('resource');
          if (samePublicAddresses(node.publicAddresses, addresses)) return node;
          const updated = await this.nodes.setPublicAddresses(
            organizationId,
            nodeId,
            node.publicAddresses,
            addresses,
          );
          if (!updated) {
            const current = await this.nodes.findById(organizationId, nodeId);
            if (!current || current.status === 'removed') throw new NotFoundError('resource');
            throw new ConflictError(
              'node_public_addresses_changed',
              'The public addresses changed meanwhile; reload them and retry.',
            );
          }
          await this.events.publish([
            nodePublicAddressesChanged({
              organizationId,
              nodeId,
              name: node.name,
              addresses,
              previous: node.publicAddresses,
              actor: resourceActor(context),
            }),
          ]);
          return updated;
        });
      },
      { permission: 'node.manage', target },
    );
  }

  issueJoinToken(
    context: SecurityContext,
    organizationId: string,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<IssueJoinTokenResult> {
    return this.accounts.reauthenticated(
      context,
      password,
      factor,
      async () => {
        await this.access.require(context.userId, 'node.manage', { organizationId });
        return this.issue.execute(
          { organizationId, actor: { kind: 'user', id: context.userId, ip: context.ip } },
          now,
        );
      },
      now,
    );
  }

  /** One server of the organization, removed ones included, for its page (#264). */
  getNode(context: SecurityContext, organizationId: string, nodeId: string): Promise<NodeRecord> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'node.manage', { organizationId });
      const node = await this.transaction.runTenant(organizationId, () =>
        this.nodes.findById(organizationId, nodeId),
      );
      if (!node) throw new NotFoundError('resource');
      return node;
    });
  }

  /**
   * Registers the certificate a node presented after a restore rolled its registered one back
   * (#487): needs `node.manage`, the caller's password and second factor, and the serial of the
   * certificate the caller reviewed (#545). Audited; the node's other certificates are revoked.
   */
  readoptNode(
    context: SecurityContext,
    organizationId: string,
    nodeId: string,
    serial: string,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<{ serial: string; notAfter: Date }> {
    return this.accounts.reauthenticated(
      context,
      password,
      factor,
      async () => {
        await this.access.require(context.userId, 'node.manage', { organizationId });
        return this.readoptions.confirm(
          { organizationId, nodeId, serial, actor: resourceActor(context) },
          now,
        );
      },
      now,
    );
  }

  /** The certificates waiting to be re-adopted, one per node at most (#487). */
  listReadoptions(context: SecurityContext, organizationId: string): Promise<ReadoptionRequest[]> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'node.manage', { organizationId });
      return this.readoptions.pending(organizationId);
    });
  }

  listNodes(
    context: SecurityContext,
    organizationId: string,
    beforeId?: string,
  ): Promise<NodeRecord[]> {
    const target = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'node.manage', target);
        return this.transaction.runTenant(organizationId, () =>
          this.nodes.listPresent(organizationId, beforeId),
        );
      },
      { permission: 'node.manage', target },
    );
  }
}
