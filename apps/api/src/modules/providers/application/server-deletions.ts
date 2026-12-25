import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  ConflictError,
  createEvent,
  isTenantId,
  NotFoundError,
  type Secret,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';
import { OrderedServers } from '../../fleet/application/ordered-servers';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { refusal } from '../domain/refusal';
import type { ServerOrderRecord } from '../domain/server-order';

import {
  CONNECTED_PROVIDER_STORE,
  type ConnectedProviderStore,
  PROVIDER_TRANSACTION,
  type ProviderTransaction,
  SERVER_ORDER_STORE,
  type ServerOrderStore,
} from './ports';
import { ServerDeletionOperation } from './server-deletion-operation';

/**
 * Deletes at its provider a server that Shipkeep ordered (ADR 0044, rule 7): its data goes, and it
 * stops costing. It takes an owner and a confirmation token of its own, and the server must have
 * left Shipkeep first, where removing it names what it holds.
 */
@Injectable()
export class ServerDeletions implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(SERVER_ORDER_STORE) private readonly orders: ServerOrderStore,
    @Inject(CONNECTED_PROVIDER_STORE) private readonly providers: ConnectedProviderStore,
    @Inject(PROVIDER_TRANSACTION) private readonly transaction: ProviderTransaction,
    private readonly operation: ServerDeletionOperation,
    private readonly servers: OrderedServers,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly targets: ConfirmationTargets,
    private readonly confirmations: ConfirmationVerifier,
    private readonly events: DomainEventBus,
  ) {}

  onModuleInit(): void {
    this.targets.register('provider_server.delete', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    if (!isTenantId(request.target)) return null;
    const order = await this.orders.find(request.organizationId, request.target);
    return order?.state === 'created' && order.deletion !== 'done' ? { name: order.name } : null;
  }

  /** What is refused comes before the token is spent. */
  async delete(
    context: SecurityContext,
    organizationId: string,
    orderId: string,
    confirmation: Secret,
    now = new Date(),
  ): Promise<ServerOrderRecord> {
    const target = { organizationId };
    const operationId = await this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'billing.manage', target);
        return this.transaction.runTenant(organizationId, async () => {
          const order = await this.orders.find(organizationId, orderId);
          if (order?.state !== 'created') throw new NotFoundError('resource');
          if (order.deletion === 'done')
            throw new ConflictError(
              'provider_server_deleted',
              `${order.name} is deleted already. It costs nothing any more.`,
            );
          const actor = resourceActor(context);
          await this.servers.letGo(organizationId, order, actor, now);
          if (!(await this.providers.named(organizationId, order.provider)))
            throw refusal('not_connected');
          const confirmationId = await this.confirmations.consume(
            confirmation,
            { organizationId, action: 'provider_server.delete', target: orderId },
            context.userId,
            now,
          );
          if (!(await this.orders.deleting(order, now)))
            throw new ConflictError(
              'provider_server_deleting',
              `${order.name} is being deleted already.`,
            );
          const begun = await this.operation.begin(organizationId, orderId, now);
          const { provider, serverId, name } = order;
          await this.events.publish([
            createEvent({
              type: 'server_order.deletion_confirmed',
              organizationId,
              actor,
              target: { type: 'server_order', id: orderId },
              payload: { provider, serverId, name, confirmationId },
              occurredAt: now,
            }),
          ]);
          return begun;
        });
      },
      { permission: 'billing.manage', target },
    );
    await this.operation.send(organizationId, operationId);
    const order = await this.transaction.runTenant(organizationId, () =>
      this.orders.find(organizationId, orderId),
    );
    if (!order) throw new NotFoundError('resource');
    return order;
  }
}
