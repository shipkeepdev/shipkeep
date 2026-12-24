import { Module } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { IdentityModule } from '../identity/identity.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { ConnectedProviders } from './application/connected-providers';
import {
  CONNECTED_PROVIDER_STORE,
  PROVIDER_TRANSACTION,
  SERVER_PROVIDER_CLIENTS,
  type ServerProviderClients,
} from './application/ports';
import { HetznerClient } from './infrastructure/hetzner.client';
import { PrismaConnectedProviderStore } from './infrastructure/prisma-connected-provider.store';
import { ServerProviderController } from './interface/server-provider.controller';

/** Servers ordered at a provider, with an organization's own key (ADR 0044). */
@Module({
  imports: [IdentityModule, TenantAccessModule],
  controllers: [ServerProviderController],
  providers: [
    ConnectedProviders,
    { provide: CONNECTED_PROVIDER_STORE, useClass: PrismaConnectedProviderStore },
    { provide: PROVIDER_TRANSACTION, useExisting: PrismaUnitOfWork },
    {
      provide: SERVER_PROVIDER_CLIENTS,
      useFactory: (): ServerProviderClients => ({ hetzner: new HetznerClient() }),
    },
  ],
})
export class ProvidersModule {}
