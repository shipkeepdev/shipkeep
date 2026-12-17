import { Inject, Injectable } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  ENDED,
  type ExternalOperation,
  KEPT_AFTER_END_MS,
  type OperationKind,
  overdue,
} from '../domain/external-operation';

import {
  EXTERNAL_OPERATION_STORE,
  type ExternalOperationStore,
  OPERATION_RECOVERY,
  type OperationHandler,
  type OperationRecovery,
} from './ports';

/**
 * Durable external operations (ADR 0036): an intent recorded before a change outside PostgreSQL,
 * the change made outside any transaction, its result recorded, then audited once. A recovery job,
 * queued with the intent, takes up an operation that the attempt which recorded it did not finish:
 * after a crash, a restart or an audit outage.
 */
@Injectable()
export class ExternalOperations {
  private readonly handlers = new Map<OperationKind, OperationHandler>();

  constructor(
    @Inject(EXTERNAL_OPERATION_STORE) private readonly store: ExternalOperationStore,
    @Inject(OPERATION_RECOVERY) private readonly recovery: OperationRecovery,
    private readonly events: DomainEventBus,
  ) {}

  /** The kind's handler, registered once by the module that makes such changes. */
  register<Intent, Result>(kind: OperationKind, handler: OperationHandler<Intent, Result>): void {
    if (this.handlers.has(kind)) throw new Error(`a handler for ${kind} is registered already`);
    this.handlers.set(kind, handler);
  }

  /**
   * Records a pending operation and queues its recovery, in one tenant transaction, before
   * anything changes outside. Operations that ended long ago go at the same time.
   */
  async begin(
    input: {
      readonly organizationId: string;
      readonly kind: OperationKind;
      readonly applicationId: string | null;
      readonly intent: unknown;
    },
    now = new Date(),
  ): Promise<string> {
    const handler = this.handler(input.kind);
    if (handler.intent(input.intent) === undefined) throw new Error('invalid operation intent');
    const id = uuidv7();
    await this.store.tenant(input.organizationId, async () => {
      await this.store.insert({ id, ...input, now });
      await this.recovery.schedule(input.organizationId, id);
      await this.store.prune(input.organizationId, new Date(now.getTime() - KEPT_AFTER_END_MS));
    });
    return id;
  }

  /**
   * Applies the operation if no attempt has, records its result, then completes it with its audit
   * in one transaction. Returns the operation once it has ended, whatever attempt ended it. Throws
   * when it cannot finish yet: the change could not be made or checked, or the audit failed. The
   * recovery job then tries again, and ends it unverified once that has lasted long enough. The
   * attempt that began it may pass its own handler, the one registered for its kind otherwise.
   */
  async run(
    organizationId: string,
    id: string,
    now = new Date(),
    own?: OperationHandler,
  ): Promise<ExternalOperation> {
    let operation = await this.read(organizationId, id);
    if (ENDED.has(operation.state)) return operation;
    const handler = own ?? this.handler(operation.kind);
    if (operation.state === 'pending') {
      await this.store.tenant(organizationId, () => this.store.attempt(organizationId, id, now));
      let result: unknown;
      try {
        result = await handler.apply(operation);
      } catch (error: unknown) {
        if (!overdue(operation, now)) throw error;
        await this.endUnverified(operation, handler, now);
        return this.read(organizationId, id);
      }
      // Another attempt may have recorded its own result first: that one stands.
      await this.store.tenant(organizationId, () =>
        this.store.applied(organizationId, id, result, now),
      );
      operation = await this.read(organizationId, id);
      if (ENDED.has(operation.state)) return operation;
    }
    const result = handler.result(operation.result);
    if (result === undefined) throw new Error('invalid operation result');
    // The audit and the end in one transaction: an audit store that fails leaves it applied.
    await this.store.tenant(organizationId, async () => {
      if (!(await this.store.end(organizationId, id, 'completed', now))) return;
      await this.events.publish(handler.completed(operation, result, now));
    });
    return this.read(organizationId, id);
  }

  private async endUnverified(
    operation: ExternalOperation,
    handler: OperationHandler,
    now: Date,
  ): Promise<void> {
    const { organizationId, id } = operation;
    await this.store.tenant(organizationId, async () => {
      if (!(await this.store.end(organizationId, id, 'unverified', now))) return;
      await this.events.publish(handler.unverified(operation, now));
    });
  }

  private async read(organizationId: string, id: string): Promise<ExternalOperation> {
    const operation = await this.store.tenant(organizationId, () =>
      this.store.find(organizationId, id),
    );
    if (!operation) throw new Error('external operation not found');
    const handler = this.handler(operation.kind);
    const intent = handler.intent(operation.intent);
    if (intent === undefined) throw new Error('invalid operation intent');
    return { ...operation, intent };
  }

  private handler(kind: OperationKind): OperationHandler {
    const handler = this.handlers.get(kind);
    if (!handler) throw new Error(`no handler for ${kind}`);
    return handler;
  }
}
