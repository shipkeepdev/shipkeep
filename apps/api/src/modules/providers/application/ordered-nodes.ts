import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';

import {
  PROVIDER_TRANSACTION,
  type ProviderTransaction,
  SERVER_ORDER_STORE,
  type ServerOrderStore,
} from './ports';

/**
 * Keeps which server an order became, in the very transaction of its enrollment: the pairing that
 * tells is deleted soon after its hour, and the server may cost for years (ADR 0044).
 */
@Injectable()
export class OrderedNodes implements OnModuleInit, OnModuleDestroy {
  private unsubscribe?: () => void;

  constructor(
    @Inject(SERVER_ORDER_STORE) private readonly orders: ServerOrderStore,
    @Inject(PROVIDER_TRANSACTION) private readonly transaction: ProviderTransaction,
    private readonly events: DomainEventBus,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.events.subscribe((event) => this.onEvent(event));
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  private async onEvent({ type, organizationId, target, payload }: DomainEvent): Promise<void> {
    const { pairingId } = payload;
    if (type !== 'fleet.node.enrolled' || !organizationId || !isTenantId(pairingId)) return;
    await this.transaction.runTenant(organizationId, () =>
      this.orders.joined(organizationId, pairingId, target.id),
    );
  }
}
