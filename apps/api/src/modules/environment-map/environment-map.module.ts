import { Module } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ConnectionsModule } from '../data/connections.module';
import { DeploymentsModule } from '../deployments/deployments.module';
import { IdentityModule } from '../identity/identity.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { EnvironmentMaps } from './application/environment-maps';
import { MapFacts } from './application/map-facts';
import { MAP_STORE, MAP_TRANSACTION } from './application/ports';
import { ServerLosses } from './application/server-losses';
import { PrismaMapStore } from './infrastructure/prisma-map.store';
import { EnvironmentMapController } from './interface/environment-map.controller';

/** The map of an environment (ADR 0045): read from the other contexts, which know nothing of it. */
@Module({
  imports: [IdentityModule, TenantAccessModule, ConnectionsModule, DeploymentsModule],
  controllers: [EnvironmentMapController],
  providers: [
    EnvironmentMaps,
    ServerLosses,
    MapFacts,
    { provide: MAP_STORE, useClass: PrismaMapStore },
    { provide: MAP_TRANSACTION, useExisting: PrismaUnitOfWork },
  ],
})
export class EnvironmentMapModule {}
