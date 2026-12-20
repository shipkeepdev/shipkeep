import { Module } from '@nestjs/common';

import { AppConfig } from '../../platform/config/app-config';
import { GUARDED_LIMITS, GuardedHttps } from '../../platform/net/guarded-https';
import { addressPolicy } from '../../platform/net/private-networks';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { IdentityModule } from '../identity/identity.module';
import { OperationsModule } from '../operations/operations.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { BackupTargetCommands } from './application/backup-target-commands';
import { BackupTargetConfirmation } from './application/backup-target-confirmation';
import { BackupUploads } from './application/backup-uploads';
import {
  BACKUP_KEY_GENERATOR,
  BACKUP_STORAGE,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_TARGET_TESTER,
  BACKUP_TRANSACTION,
} from './application/ports';
import { generateBackupKeys } from './infrastructure/age-keys';
import { PrismaBackupStore } from './infrastructure/prisma-backup.store';
import { PrismaBackupTargetStore } from './infrastructure/prisma-backup-target.store';
import { S3BackupStorage } from './infrastructure/s3-backup-storage';
import { S3TargetTester } from './infrastructure/s3-target-tester';
import { BackupTargetController } from './interface/backup-target.controller';

/** Connections to storages; the tests give one that trusts the storage under test. */
export const BACKUP_HTTPS = Symbol('BackupHttps');
export type BackupHttps = (timeoutMs?: number) => GuardedHttps;
/** How long a storage has to put the parts of an archive together. */
const COMPLETION_MS = 5 * 60_000;

/** Backups of databases and volumes (ADR 0038): for now, the targets they will go to. */
@Module({
  imports: [IdentityModule, TenantAccessModule, ConfirmationsModule, OperationsModule],
  controllers: [BackupTargetController],
  providers: [
    BackupTargetCommands,
    BackupTargetConfirmation,
    { provide: BACKUP_TARGET_STORE, useClass: PrismaBackupTargetStore },
    {
      provide: BACKUP_HTTPS,
      // Public addresses, and the private networks the operator opened to storages.
      useFactory: (config: AppConfig): BackupHttps => {
        const allows = addressPolicy(config.get('SHIPKEEP_BACKUP_PRIVATE_NETWORKS') ?? []);
        return (timeoutMs = GUARDED_LIMITS.timeoutMs) =>
          new GuardedHttps({ allows, limits: { ...GUARDED_LIMITS, timeoutMs } });
      },
      inject: [AppConfig],
    },
    {
      provide: BACKUP_TARGET_TESTER,
      useFactory: (https: BackupHttps) => new S3TargetTester(https()),
      inject: [BACKUP_HTTPS],
    },
    {
      provide: BACKUP_STORAGE,
      useFactory: (https: BackupHttps) => new S3BackupStorage(https(), https(COMPLETION_MS)),
      inject: [BACKUP_HTTPS],
    },
    BackupUploads,
    { provide: BACKUP_STORE, useClass: PrismaBackupStore },
    { provide: BACKUP_KEY_GENERATOR, useValue: generateBackupKeys },
    { provide: BACKUP_TRANSACTION, useExisting: PrismaUnitOfWork },
  ],
})
export class BackupsModule {}
