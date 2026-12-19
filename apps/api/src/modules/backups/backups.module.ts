import { Module } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';

import { newIdentity } from '../../platform/backup/instance-backup';
import { AppConfig } from '../../platform/config/app-config';
import { GuardedHttps } from '../../platform/net/guarded-https';
import { addressPolicy } from '../../platform/net/private-networks';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { IdentityModule } from '../identity/identity.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { BackupTargetCommands } from './application/backup-target-commands';
import { BackupTargetConfirmation } from './application/backup-target-confirmation';
import {
  BACKUP_KEY_GENERATOR,
  BACKUP_TARGET_STORE,
  BACKUP_TARGET_TESTER,
  BACKUP_TRANSACTION,
  type BackupKeyGenerator,
} from './application/ports';
import { PrismaBackupTargetStore } from './infrastructure/prisma-backup-target.store';
import { S3TargetTester } from './infrastructure/s3-target-tester';
import { BackupTargetController } from './interface/backup-target.controller';

/** Backups of databases and volumes (ADR 0038): for now, the targets they will go to. */
@Module({
  imports: [IdentityModule, TenantAccessModule, ConfirmationsModule],
  controllers: [BackupTargetController],
  providers: [
    BackupTargetCommands,
    BackupTargetConfirmation,
    { provide: BACKUP_TARGET_STORE, useClass: PrismaBackupTargetStore },
    {
      provide: BACKUP_TARGET_TESTER,
      // Public addresses, and the private networks the operator opened to storages.
      useFactory: (config: AppConfig) =>
        new S3TargetTester(
          new GuardedHttps({
            allows: addressPolicy(config.get('SHIPKEEP_BACKUP_PRIVATE_NETWORKS') ?? []),
          }),
        ),
      inject: [AppConfig],
    },
    {
      provide: BACKUP_KEY_GENERATOR,
      useValue: (async () => {
        const { identity, recipient } = await newIdentity();
        return { identity: new Secret(identity), recipient };
      }) satisfies BackupKeyGenerator,
    },
    { provide: BACKUP_TRANSACTION, useExisting: PrismaUnitOfWork },
  ],
})
export class BackupsModule {}
