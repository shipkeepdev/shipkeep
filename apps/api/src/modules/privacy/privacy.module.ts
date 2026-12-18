import { Module } from '@nestjs/common';

import { JobsModule } from '../../platform/jobs/jobs.module';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { IdentityModule } from '../identity/identity.module';

import { AccountConfirmationTarget } from './application/account-confirmation-target';
import { AccountDeletion } from './application/account-deletion';
import { AccountExport } from './application/account-export';
import { ACCOUNT_DELETION_STORE, ACCOUNT_EXPORT_STORE, PURGE_STORE } from './application/ports';
import { PurgeRunner } from './application/purge-runner';
import { PrismaAccountDeletionStore } from './infrastructure/prisma-account-deletion.store';
import { PrismaPurgeStore } from './infrastructure/prisma-purge.store';
import { PurgeWorker } from './infrastructure/purge-worker';
import { AccountPrivacyController } from './interface/account-privacy.controller';

/**
 * Deletion and export of accounts and organizations (ADR 0037, section 8): the requests, the
 * exports and the purges that follow the grace period.
 */
@Module({
  imports: [JobsModule, IdentityModule, ConfirmationsModule],
  controllers: [AccountPrivacyController],
  providers: [
    AccountDeletion,
    AccountExport,
    AccountConfirmationTarget,
    PurgeRunner,
    PurgeWorker,
    PrismaAccountDeletionStore,
    { provide: ACCOUNT_DELETION_STORE, useExisting: PrismaAccountDeletionStore },
    { provide: ACCOUNT_EXPORT_STORE, useExisting: PrismaAccountDeletionStore },
    { provide: PURGE_STORE, useClass: PrismaPurgeStore },
  ],
  exports: [AccountDeletion, AccountExport, PurgeRunner, PurgeWorker],
})
export class PrivacyModule {}
