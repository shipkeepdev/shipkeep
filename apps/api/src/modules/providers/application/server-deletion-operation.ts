import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  createEvent,
  type DomainEvent,
  isDomainError,
  NotFoundError,
  type Secret,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { OrderedServers } from '../../fleet/application/ordered-servers';
import { ExternalOperations } from '../../operations/application/external-operations';
import {
  type ClaimFence,
  OperationAbandoned,
  OperationInProgress,
  type OperationOutcome,
} from '../../operations/application/ports';
import type { ExternalOperation } from '../../operations/domain/external-operation';
import { refusal } from '../domain/refusal';
import {
  type ServerDeletionResult,
  serverDeletionResult,
  type ServerOrderIntent,
  serverOrderIntent,
  type ServerOrderRecord,
} from '../domain/server-order';
import type { ConnectedProvider } from '../domain/server-provider';

import {
  CONNECTED_PROVIDER_STORE,
  type ConnectedProviderStore,
  PROVIDER_TRANSACTION,
  type ProviderTransaction,
  type Removal,
  SERVER_ORDER_STORE,
  SERVER_PROVIDER_CLIENTS,
  type ServerOrderStore,
  type ServerProviderClients,
} from './ports';

type Operation = ExternalOperation<ServerOrderIntent, ServerDeletionResult>;

/** What an attempt reads right before it asks the provider. */
interface Subject {
  readonly order: ServerOrderRecord & { readonly serverId: number };
  readonly connected: ConnectedProvider;
  readonly key: Secret;
}

/**
 * The deletion of an ordered server at its provider, as a durable external operation (ADR 0036,
 * ADR 0044). Asking twice deletes once, so recovery asks again until the provider answers. Every
 * attempt checks first that the server is not in Shipkeep: days may pass before a provider answers,
 * and somebody may have connected it again.
 */
@Injectable()
export class ServerDeletionOperation implements OnModuleInit {
  private readonly logger = new Logger(ServerDeletionOperation.name);

  constructor(
    @Inject(SERVER_ORDER_STORE) private readonly orders: ServerOrderStore,
    @Inject(CONNECTED_PROVIDER_STORE) private readonly providers: ConnectedProviderStore,
    @Inject(SERVER_PROVIDER_CLIENTS) private readonly clients: ServerProviderClients,
    @Inject(PROVIDER_TRANSACTION) private readonly transaction: ProviderTransaction,
    private readonly servers: OrderedServers,
    private readonly operations: ExternalOperations,
  ) {}

  onModuleInit(): void {
    this.operations.register<ServerOrderIntent, ServerDeletionResult>('server_deletion', {
      releaseOnFailure: true,
      intent: serverOrderIntent,
      result: serverDeletionResult,
      apply: (operation, fence) => this.delete(operation, fence),
      completed: (operation, { found }, now) => [
        event('server_deleted', operation, { found }, now),
      ],
      abandoned: (operation, reason, now) => [
        event('deletion_refused', operation, { refusal: reason.code }, now),
      ],
      unverified: (operation, now) => [
        event('deletion_refused', operation, { refusal: refusal('unanswered').code }, now),
      ],
      ended: (operation, outcome, now) => this.ended(operation, outcome, now),
    });
  }

  /** Records the operation of a deletion, in the transaction that records its confirmation. */
  begin(organizationId: string, orderId: string, now: Date): Promise<string> {
    const intent: ServerOrderIntent = { orderId };
    return this.operations.begin(
      { organizationId, kind: 'server_deletion', applicationId: null, intent },
      now,
    );
  }

  /** Asks at once, rather than when recovery comes round. What became of it is on the order. */
  async send(organizationId: string, operationId: string): Promise<void> {
    try {
      await this.operations.run(organizationId, operationId);
    } catch (error: unknown) {
      // The error stays out of the log: it may carry the provider's or the store's details.
      if (!isDomainError(error) && !(error instanceof OperationInProgress))
        this.logger.warn({ organizationId, operationId }, 'a server deletion is left to recovery');
    }
  }

  private async delete(operation: Operation, fence: ClaimFence): Promise<ServerDeletionResult> {
    const { order, connected, key } = await this.subject(operation).catch((error: unknown) => {
      // What refuses it here is final; a store that failed is not.
      throw isDomainError(error) ? new OperationAbandoned(error) : error;
    });
    if (!fence.inTime()) throw new Error('this deletion ran out of time');
    let removal: Removal;
    try {
      removal = await this.clients[order.provider].remove(key, order.serverId, order.id);
    } catch (error: unknown) {
      // Only a provider that is busy, or out of reach, answers otherwise a moment later.
      if (isDomainError(error) && error.code !== refusal('busy').code)
        throw new OperationAbandoned(error);
      throw error;
    }
    if (removal === 'not_ours') throw new OperationAbandoned(refusal('server_not_ours'));
    if (removal === 'deleted') return { found: true };
    // The key it was ordered with shows every server of its project: this one is gone. Another key
    // may open another project, where the server never was.
    if (connected.id === order.providerId && connected.version === order.keyVersion)
      return { found: false };
    throw new OperationAbandoned(refusal('server_unseen'));
  }

  private subject({ organizationId, intent }: Operation): Promise<Subject> {
    return this.transaction.runTenant(organizationId, async () => {
      const order = await this.orders.find(organizationId, intent.orderId);
      if (!order?.serverId) throw new NotFoundError('resource');
      await this.servers.assertGone(organizationId, order);
      const connected = await this.providers.named(organizationId, order.provider);
      const key = connected && (await this.providers.key(organizationId, connected.id));
      if (!key) throw refusal('not_connected');
      return { order: { ...order, serverId: order.serverId }, connected, key };
    });
  }

  private async ended(
    { organizationId, intent: { orderId: id } }: Operation,
    outcome: OperationOutcome<ServerDeletionResult>,
    now: Date,
  ): Promise<void> {
    const kept =
      outcome.state === 'completed'
        ? null
        : outcome.state === 'abandoned'
          ? outcome.refusal.code
          : refusal('unanswered').code;
    await this.orders.deleted({ organizationId, id }, kept, now);
  }
}

function event(
  what: 'server_deleted' | 'deletion_refused',
  { organizationId, intent }: Operation,
  payload: Readonly<Record<string, string | boolean>>,
  occurredAt: Date,
): DomainEvent {
  return createEvent({
    type: `server_order.${what}`,
    organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'server_order', id: intent.orderId },
    payload,
    occurredAt,
  });
}
