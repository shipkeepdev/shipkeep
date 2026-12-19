import { Module } from '@nestjs/common';

import { JobsModule } from '../../platform/jobs/jobs.module';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { DeploymentsModule } from '../deployments/deployments.module';
import { AgentActions } from '../fleet/application/agent-actions';
import { FleetModule } from '../fleet/fleet.module';

import { DatabaseRuns } from './application/database-runs';
import {
  DATABASE_ACTIONS,
  DATABASE_LOGINS,
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  DATABASE_WAKER,
} from './application/ports';
import { DatabaseQueue } from './infrastructure/database-queue';
import { DatabaseWorker } from './infrastructure/database-worker';
import { PrismaDatabaseLoginStore } from './infrastructure/prisma-database-login.store';
import { PrismaDatabaseStore } from './infrastructure/prisma-database.store';

/** Managed databases (ADR 0038): what they are, and the operations that run them. */
@Module({
  imports: [DeploymentsModule, FleetModule, JobsModule],
  providers: [
    { provide: DATABASE_STORE, useClass: PrismaDatabaseStore },
    { provide: DATABASE_LOGINS, useClass: PrismaDatabaseLoginStore },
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
