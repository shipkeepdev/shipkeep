import { Module } from '@nestjs/common';

import { JobsModule } from '../../platform/jobs/jobs.module';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { BackupsModule } from '../backups/backups.module';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { DeploymentsModule } from '../deployments/deployments.module';
import { AgentActions } from '../fleet/application/agent-actions';
import { FleetModule } from '../fleet/fleet.module';
import { IdentityModule } from '../identity/identity.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { ConnectionsModule } from './connections.module';
import { DatabaseCommands } from './application/database-commands';
import { DatabaseCreation } from './application/database-creation';
import { DatabaseDeletion } from './application/database-deletion';
import { DatabaseInPlace } from './application/database-in-place';
import { DatabaseRestores } from './application/database-restores';
import { DatabaseRuns } from './application/database-runs';
import { OrganizationDatabases } from './application/organization-databases';
import {
  DATABASE_ACTIONS,
  DATABASE_PLACES,
  DATABASE_TRANSACTION,
  DATABASE_WAKER,
} from './application/ports';
import { DatabaseQueue } from './infrastructure/database-queue';
import { DatabaseWorker } from './infrastructure/database-worker';
import { PrismaDatabasePlaces } from './infrastructure/prisma-database-places';
import { DatabaseController } from './interface/database.controller';

/** Managed databases (ADR 0038): what they are, and the operations that run them. */
@Module({
  imports: [
    IdentityModule,
    TenantAccessModule,
    ConnectionsModule,
    // A restore reads a backup. Backups need the stored databases alone, not this module.
    BackupsModule,
    ConfirmationsModule,
    DeploymentsModule,
    FleetModule,
    JobsModule,
  ],
  controllers: [DatabaseController],
  providers: [
    DatabaseCommands,
    DatabaseCreation,
    DatabaseInPlace,
    { provide: DATABASE_PLACES, useClass: PrismaDatabasePlaces },
    DatabaseRestores,
    DatabaseDeletion,
    OrganizationDatabases,
    { provide: DATABASE_TRANSACTION, useExisting: PrismaUnitOfWork },
    { provide: DATABASE_ACTIONS, useExisting: AgentActions },
    DatabaseQueue,
    { provide: DATABASE_WAKER, useExisting: DatabaseQueue },
    DatabaseRuns,
    DatabaseWorker,
  ],
  exports: [DatabaseWorker],
})
export class DataModule {}
