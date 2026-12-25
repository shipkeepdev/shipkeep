import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, createEvent, NotFoundError, type Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { OrderedServers } from '../../fleet/application/ordered-servers';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { refusal } from '../domain/refusal';
import { dearer, type MonthlyPrice, offerOf } from '../domain/server-offer';
import type { ServerOrderRecord } from '../domain/server-order';

import { ConnectedProviders } from './connected-providers';
import {
  CONNECTED_PROVIDER_STORE,
  type ConnectedProviderStore,
  PROVIDER_TRANSACTION,
  type ProviderTransaction,
  SERVER_ORDER_STORE,
  SERVER_PROVIDER_CLIENTS,
  type ServerOrderStore,
  type ServerProviderClients,
} from './ports';
import { ServerOrderOperation } from './server-order-operation';

/** What an owner confirmed: a type, in a place, at a price. */
export interface ServerChoice {
  readonly name: string;
  readonly type: string;
  readonly place: string;
  readonly currency: string;
  readonly monthly: MonthlyPrice;
  /** Public keys of the owner that the provider already has. */
  readonly publicKeys: readonly number[];
}

/** The page follows the last orders; the audit log keeps them all. */
const SHOWN_ORDERS = 20;

/**
 * Orders a server with the key of an organization (ADR 0044). An order spends the owner's money: it
 * takes an owner, with the password and the second factor, and never costs more than what was
 * confirmed. It is recorded before it is sent, and sent once.
 */
@Injectable()
export class ServerOrders {
  constructor(
    @Inject(SERVER_ORDER_STORE) private readonly orders: ServerOrderStore,
    @Inject(CONNECTED_PROVIDER_STORE) private readonly providers: ConnectedProviderStore,
    @Inject(SERVER_PROVIDER_CLIENTS) private readonly clients: ServerProviderClients,
    @Inject(PROVIDER_TRANSACTION) private readonly transaction: ProviderTransaction,
    private readonly connections: ConnectedProviders,
    private readonly operation: ServerOrderOperation,
    private readonly servers: OrderedServers,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  /** For whoever adds servers: what was ordered, and what became of it; for one server, its order. */
  list(
    context: SecurityContext,
    organizationId: string,
    nodeId?: string,
  ): Promise<readonly ServerOrderRecord[]> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'node.manage', { organizationId });
      return this.transaction.runTenant(organizationId, () =>
        this.orders.list(organizationId, SHOWN_ORDERS, nodeId),
      );
    });
  }

  /** What can refuse the order comes first, so that a refusal costs no one-time password. */
  async order(
    context: SecurityContext,
    organizationId: string,
    providerId: string,
    choice: ServerChoice,
    password: Secret,
    factor: MfaProofInput,
  ): Promise<ServerOrderRecord> {
    const { connected, key } = await this.connections.forOrders(
      context,
      organizationId,
      providerId,
    );
    const { name, type, place, currency, publicKeys } = choice;
    const catalogue = await this.clients[connected.provider].catalogue(key);
    const offer = offerOf(catalogue, type, place);
    if (!offer?.available) throw refusal('sold_out');
    if (catalogue.currency !== currency || dearer(offer.monthly, choice.monthly))
      throw new ConflictError(
        'server_price_changed',
        'The price went up since the page read it. Nothing was ordered: open the page again.',
      );
    const firstBoot = await this.servers.firstBoot();
    const id = uuidv7();
    const { operationId, script } = await this.accounts.reauthenticated(
      context,
      password,
      factor,
      async () => {
        await this.access.require(context.userId, 'billing.manage', { organizationId });
        return this.transaction.runTenant(organizationId, async () => {
          // The key was read before the password: it may have been removed or replaced since.
          const current = await this.providers.find(organizationId, providerId);
          if (current?.version !== connected.version) throw new NotFoundError('resource');
          const now = new Date();
          const actor = resourceActor(context);
          const awaited = await this.servers.open(organizationId, name, firstBoot, actor, now);
          await this.orders.insert({
            id,
            organizationId,
            provider: connected.provider,
            providerId,
            keyVersion: connected.version,
            pairingId: awaited.pairingId,
            name,
            type,
            place,
            city: catalogue.places.find((one) => one.id === place)?.city ?? place,
            currency,
            monthly: offer.monthly,
            state: 'sending',
            refusal: null,
            serverId: null,
            address: null,
            network: null,
            nodeId: null,
            deletion: null,
            deletionRefusal: null,
            createdAt: now,
            updatedAt: now,
          });
          const begun = await this.operation.begin(organizationId, id, now);
          await this.events.publish([
            createEvent({
              type: 'server_order.confirmed',
              organizationId,
              actor,
              target: { type: 'server_order', id },
              payload: {
                provider: connected.provider,
                name,
                type,
                place,
                currency,
                ...offer.monthly,
              },
              occurredAt: now,
            }),
          ]);
          return { operationId: begun, script: awaited.firstBoot };
        });
      },
    );
    await this.operation.send(organizationId, operationId, {
      provider: connected.provider,
      key,
      order: { id, name, type, place, publicKeys, firstBoot: script },
    });
    const order = await this.transaction.runTenant(organizationId, () =>
      this.orders.find(organizationId, id),
    );
    if (!order) throw new NotFoundError('resource');
    return order;
  }
}
