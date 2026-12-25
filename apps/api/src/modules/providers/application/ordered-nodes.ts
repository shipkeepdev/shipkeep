import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { isPublicAddress } from '../../../platform/net/public-address';
import { publicPeerAddress } from '../../fleet/domain/node-address';
import { cameFrom, orderedAddresses } from '../../fleet/domain/server-pairing';

import {
  PROVIDER_TRANSACTION,
  type ProviderTransaction,
  SERVER_ORDER_STORE,
  type ServerOrderStore,
} from './ports';

/**
 * Keeps which server an order became, in the very transaction of its enrollment: the pairing that
 * tells is deleted soon after its hour, and the server may cost for years (ADR 0044). One that was
 * connected by hand, or again, is known by the address it enrolls from: it is not deleted at its
 * provider while it is here, even when nobody declared its address.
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

  private async onEvent(event: DomainEvent): Promise<void> {
    const { type, organizationId, actor, target, payload } = event;
    if (type !== 'fleet.node.enrolled' || !organizationId) return;
    const { pairingId } = payload;
    await this.transaction.runTenant(organizationId, async () => {
      if (isTenantId(pairingId) && (await this.orders.joined(organizationId, pairingId, target.id)))
        return;
      const source = publicPeerAddress(actor.ip, isPublicAddress);
      if (!source) return;
      // A provider gives an address again: the newest order is the one that has it now.
      const order = (await this.orders.standing(organizationId)).find(({ address, network }) =>
        cameFrom(source, orderedAddresses({ ipv4: address, ipv6: network }, isPublicAddress)),
      );
      if (order) await this.orders.became(order, target.id);
    });
  }
}
