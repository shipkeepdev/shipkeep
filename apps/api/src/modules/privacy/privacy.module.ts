import { Module } from '@nestjs/common';

import { JobsModule } from '../../platform/jobs/jobs.module';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { IdentityModule } from '../identity/identity.module';
import { ObservabilityModule } from '../observability/observability.module';
import { OperationsModule } from '../operations/operations.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';
import { RegistriesModule } from '../registries/registries.module';

import { AccountConfirmationTarget } from './application/account-confirmation-target';
import { AccountDeletion } from './application/account-deletion';
import { AccountExport } from './application/account-export';
import { BackupRecords } from './application/backup-records';
import { OrganizationConfirmationTarget } from './application/organization-confirmation-target';
import { OrganizationDeletion } from './application/organization-deletion';
import { OrganizationExport } from './application/organization-export';
import { OrganizationPurgeSteps } from './application/organization-purge-steps';
import {
  ACCOUNT_DELETION_STORE,
  ACCOUNT_EXPORT_STORE,
  BACKUP_RECORD_STORE,
  ORGANIZATION_DELETION_STORE,
  ORGANIZATION_EXPORT_STORE,
  PURGE_STORE,
} from './application/ports';
import { PurgeRunner } from './application/purge-runner';
import { PrismaAccountDeletionStore } from './infrastructure/prisma-account-deletion.store';
import { PrismaBackupRecordStore } from './infrastructure/prisma-backup-record.store';
import { PrismaOrganizationDeletionStore } from './infrastructure/prisma-organization-deletion.store';
import { PrismaOrganizationExportStore } from './infrastructure/prisma-organization-export.store';
import { PrismaPurgeStore } from './infrastructure/prisma-purge.store';
import { PurgeWorker } from './infrastructure/purge-worker';
import { AccountPrivacyController } from './interface/account-privacy.controller';
import { OrganizationPrivacyController } from './interface/organization-privacy.controller';

/**
 * Deletion and export of accounts and organizations (ADR 0037, section 8): the requests, the
 * exports and the purges that follow the grace period.
 */
@Module({
  imports: [
    JobsModule,
    IdentityModule,
    ConfirmationsModule,
    TenantAccessModule,
    OperationsModule,
    RegistriesModule,
    ObservabilityModule,
  ],
  controllers: [AccountPrivacyController, OrganizationPrivacyController],
  providers: [
    AccountDeletion,
    AccountExport,
    AccountConfirmationTarget,
    BackupRecords,
    OrganizationDeletion,
    OrganizationExport,
    OrganizationConfirmationTarget,
    OrganizationPurgeSteps,
    PurgeRunner,
    PurgeWorker,
    PrismaAccountDeletionStore,
    { provide: ACCOUNT_DELETION_STORE, useExisting: PrismaAccountDeletionStore },
    { provide: ACCOUNT_EXPORT_STORE, useExisting: PrismaAccountDeletionStore },
    { provide: PURGE_STORE, useClass: PrismaPurgeStore },
    { provide: ORGANIZATION_DELETION_STORE, useClass: PrismaOrganizationDeletionStore },
    { provide: BACKUP_RECORD_STORE, useClass: PrismaBackupRecordStore },
    { provide: ORGANIZATION_EXPORT_STORE, useClass: PrismaOrganizationExportStore },
  ],
  exports: [
    AccountDeletion,
    AccountExport,
    BackupRecords,
    OrganizationDeletion,
    OrganizationExport,
    PurgeRunner,
    PurgeWorker,
  ],
})
export class PrivacyModule {}
