import { Module } from '@nestjs/common';

import { JobsModule } from '../../platform/jobs/jobs.module';

import { ExternalOperations } from './application/external-operations';
import { EXTERNAL_OPERATION_STORE, OPERATION_RECOVERY } from './application/ports';
import {
  ExternalOperationsWorker,
  PgBossOperationRecovery,
} from './infrastructure/operation-recovery';
import { PrismaExternalOperationStore } from './infrastructure/prisma-external-operation.store';

/** Durable external operations (ADR 0036), for the modules that change things outside PostgreSQL. */
@Module({
  imports: [JobsModule],
  providers: [
    ExternalOperations,
    ExternalOperationsWorker,
    { provide: EXTERNAL_OPERATION_STORE, useClass: PrismaExternalOperationStore },
    { provide: OPERATION_RECOVERY, useClass: PgBossOperationRecovery },
  ],
  exports: [ExternalOperations, ExternalOperationsWorker],
})
export class OperationsModule {}
