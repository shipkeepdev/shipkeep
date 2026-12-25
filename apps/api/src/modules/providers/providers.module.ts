import { Module } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { FleetModule } from '../fleet/fleet.module';
import { IdentityModule } from '../identity/identity.module';
import { OperationsModule } from '../operations/operations.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { ConnectedProviders } from './application/connected-providers';
import { OrderedNodes } from './application/ordered-nodes';
import {
  CONNECTED_PROVIDER_STORE,
  PROVIDER_TRANSACTION,
  SERVER_ORDER_STORE,
  SERVER_PROVIDER_CLIENTS,
  type ServerProviderClients,
} from './application/ports';
import { ServerDeletionOperation } from './application/server-deletion-operation';
import { ServerDeletions } from './application/server-deletions';
import { ServerOrderOperation } from './application/server-order-operation';
import { ServerOrders } from './application/server-orders';
import { HetznerClient } from './infrastructure/hetzner.client';
import { PrismaConnectedProviderStore } from './infrastructure/prisma-connected-provider.store';
import { PrismaServerOrderStore } from './infrastructure/prisma-server-order.store';
import { ServerProviderController } from './interface/server-provider.controller';

/** Servers ordered at a provider, with an organization's own key (ADR 0044). */
@Module({
  imports: [IdentityModule, TenantAccessModule, ConfirmationsModule, OperationsModule, FleetModule],
  controllers: [ServerProviderController],
  providers: [
    ConnectedProviders,
    ServerOrders,
    ServerOrderOperation,
    ServerDeletions,
    ServerDeletionOperation,
    OrderedNodes,
    { provide: SERVER_ORDER_STORE, useClass: PrismaServerOrderStore },
    { provide: CONNECTED_PROVIDER_STORE, useClass: PrismaConnectedProviderStore },
    { provide: PROVIDER_TRANSACTION, useExisting: PrismaUnitOfWork },
    {
      provide: SERVER_PROVIDER_CLIENTS,
      useFactory: (): ServerProviderClients => ({ hetzner: new HetznerClient() }),
    },
  ],
})
export class ProvidersModule {}
