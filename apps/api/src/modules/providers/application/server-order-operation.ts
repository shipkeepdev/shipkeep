import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  createEvent,
  type DomainEvent,
  isDomainError,
  type Secret,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { OrderedServers } from '../../fleet/application/ordered-servers';
import { ExternalOperations } from '../../operations/application/external-operations';
import {
  type ClaimFence,
  OperationAbandoned,
  type OperationHandler,
  OperationInProgress,
  type OperationOutcome,
  OperationUnverifiable,
} from '../../operations/application/ports';
import type { ExternalOperation } from '../../operations/domain/external-operation';
import type { OrderedServer } from '../domain/hetzner-api';
import { refusal } from '../domain/refusal';
import {
  ORDER_LOST_AFTER_MS,
  type ServerOrderIntent,
  serverOrderIntent,
  type ServerOrderRecord,
  type ServerOrderResult,
  serverOrderResult,
} from '../domain/server-order';
import type { ServerProviderName } from '../domain/server-provider';

import {
  CONNECTED_PROVIDER_STORE,
  type ConnectedProviderStore,
  PROVIDER_TRANSACTION,
  type ProviderTransaction,
  SERVER_ORDER_STORE,
  SERVER_PROVIDER_CLIENTS,
  type ServerOrder,
  type ServerOrderStore,
  type ServerProviderClients,
} from './ports';

type Operation = ExternalOperation<ServerOrderIntent, ServerOrderResult>;
type Handler = OperationHandler<ServerOrderIntent, ServerOrderResult>;

/** An order about to leave, held by the request that confirmed it and written nowhere. */
export interface OrderToSend {
  readonly provider: ServerProviderName;
  readonly key: Secret;
  readonly order: ServerOrder;
}

/**
 * The order of a server, as a durable external operation (ADR 0036, ADR 0044). **Only the request
 * that confirmed an order sends it**, once: it alone holds the first-boot script. Every other
 * attempt, after a lost answer, a crash or a restart, looks for the server that carries the order as
 * its label, and never buys anything.
 */
@Injectable()
export class ServerOrderOperation implements OnModuleInit {
  private readonly logger = new Logger(ServerOrderOperation.name);

  constructor(
    @Inject(SERVER_ORDER_STORE) private readonly orders: ServerOrderStore,
    @Inject(CONNECTED_PROVIDER_STORE) private readonly providers: ConnectedProviderStore,
    @Inject(SERVER_PROVIDER_CLIENTS) private readonly clients: ServerProviderClients,
    @Inject(PROVIDER_TRANSACTION) private readonly transaction: ProviderTransaction,
    private readonly servers: OrderedServers,
    private readonly operations: ExternalOperations,
  ) {}

  onModuleInit(): void {
    this.operations.register(
      'server_order',
      this.handler((operation) => this.lookFor(operation)),
    );
  }

  /** Records the operation of an order, in the transaction that records the order. */
  begin(organizationId: string, orderId: string, now: Date): Promise<string> {
    const intent: ServerOrderIntent = { orderId };
    return this.operations.begin(
      { organizationId, kind: 'server_order', applicationId: null, intent },
      now,
    );
  }

  /**
   * Sends the order. A refusal is not the request's failure: the order says why no server was
   * created. A lost answer leaves the order to recovery, which looks for the server.
   */
  async send(organizationId: string, operationId: string, sent: OrderToSend): Promise<void> {
    const handler = this.handler((operation, fence) => this.order(operation, sent, fence));
    try {
      await this.operations.run(organizationId, operationId, undefined, handler);
    } catch (error: unknown) {
      // The error stays out of the log: it may carry the provider's or the store's details.
      if (!isDomainError(error) && !(error instanceof OperationInProgress))
        this.logger.warn({ organizationId, operationId }, 'a server order is left to recovery');
    }
  }

  private handler(apply: Handler['apply']): OperationHandler {
    const handler: Handler = {
      // Recovery only looks: it may take over as soon as the order was sent.
      releaseOnFailure: true,
      intent: serverOrderIntent,
      result: serverOrderResult,
      apply,
      completed: (operation, { serverId, address }, now) => [
        event('created', operation, { serverId, address }, now),
      ],
      abandoned: (operation, reason, now) => [
        event('refused', operation, { refusal: reason.code }, now),
      ],
      unverified: (operation, now) => [event('unknown', operation, {}, now)],
      ended: (operation, outcome, now) => this.ended(operation, outcome, now),
    };
    return handler;
  }

  private async order(
    { attempts }: Operation,
    { provider, key, order }: OrderToSend,
    fence: ClaimFence,
  ): Promise<ServerOrderResult> {
    // Another attempt came first, and may have looked already: nothing is sent any more.
    if (attempts !== 1 || !fence.inTime()) throw new Error('this order was taken up already');
    const client = this.clients[provider];
    const sent = await client.order(key, order);
    if (sent.outcome === 'refused') throw new OperationAbandoned(refusal(sent.reason));
    if (sent.outcome === 'ordered') return resultOf(sent.server);
    const found = await client.findOrdered(key, order.id);
    if (!found) throw new Error('the answer to this order was lost');
    return resultOf(found);
  }

  private async lookFor(operation: Operation): Promise<ServerOrderResult> {
    const { organizationId, intent, createdAt } = operation;
    const late = Date.now() - createdAt.getTime() > ORDER_LOST_AFTER_MS;
    const { order, connected, key } = await this.transaction.runTenant(organizationId, async () => {
      const read = await this.orders.find(organizationId, intent.orderId);
      const id = read?.providerId;
      return {
        order: read,
        connected: id ? await this.providers.find(organizationId, id) : undefined,
        key: id ? await this.providers.key(organizationId, id) : undefined,
      };
    });
    if (!order || !connected || !key) return unanswered(late);
    let found: OrderedServer | undefined;
    try {
      found = await this.clients[order.provider].findOrdered(key, order.id);
    } catch (error: unknown) {
      // A key that the provider no longer knows will never tell; one out of reach will.
      if (isDomainError(error) && error.code === refusal('key_unknown').code)
        return unanswered(late);
      throw error;
    }
    if (found) return resultOf(found);
    // Another key may open another project, where the server is not.
    if (connected.version !== order.keyVersion || !late) return unanswered(late);
    throw new OperationAbandoned(refusal('not_created'));
  }

  private async ended(
    { organizationId, intent: { orderId: id } }: Operation,
    outcome: OperationOutcome<ServerOrderResult>,
    now: Date,
  ): Promise<void> {
    const order: ServerOrderRecord | undefined = await this.orders.find(organizationId, id);
    if (!order) return;
    const { pairingId } = order;
    if (outcome.state === 'completed') {
      const { serverId, address, network } = outcome.result;
      await this.orders.end(order, { state: 'created', serverId, address }, now);
      if (pairingId)
        await this.servers.created(
          organizationId,
          pairingId,
          { ipv4: address, ipv6: network },
          now,
        );
      return;
    }
    if (outcome.state === 'abandoned') {
      await this.orders.end(order, { state: 'refused', refusal: outcome.refusal.code }, now);
      if (pairingId) await this.servers.notCreated(organizationId, pairingId, now);
      return;
    }
    // Its pairing stays: should the server come, its code still opens it.
    await this.orders.end(order, { state: 'unknown' }, now);
  }
}

/** Not found: to be looked for again, or never to be known. */
function unanswered(late: boolean): never {
  throw late ? new OperationUnverifiable() : new Error('no server carries this order yet');
}

function resultOf({ id, address, network }: OrderedServer): ServerOrderResult {
  return { serverId: id, address, network };
}

function event(
  outcome: 'created' | 'refused' | 'unknown',
  { organizationId, intent }: Operation,
  payload: Readonly<Record<string, string | number | null>>,
  occurredAt: Date,
): DomainEvent {
  return createEvent({
    type: `server_order.${outcome}`,
    organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'server_order', id: intent.orderId },
    payload,
    occurredAt,
  });
}
