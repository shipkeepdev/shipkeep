import { Module } from '@nestjs/common';

import { AppConfig } from '../../platform/config/app-config';
import { JobsModule } from '../../platform/jobs/jobs.module';
import { GUARDED_LIMITS, GuardedHttps } from '../../platform/net/guarded-https';
import { addressPolicy } from '../../platform/net/private-networks';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { AppsModule } from '../apps/apps.module';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { ConnectionsModule } from '../data/connections.module';
import { DeploymentsModule } from '../deployments/deployments.module';
import { AgentActions } from '../fleet/application/agent-actions';
import { FleetModule } from '../fleet/fleet.module';
import { IdentityModule } from '../identity/identity.module';
import { OperationsModule } from '../operations/operations.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { BackupAccess } from './application/backup-access';
import { BackupCancellations } from './application/backup-cancellations';
import { BackupCommands } from './application/backup-commands';
import { BackupConfirmation } from './application/backup-confirmation';
import { BackupRemovals } from './application/backup-removals';
import { BackupRequests } from './application/backup-requests';
import { BackupRestores } from './application/backup-restores';
import { BackupRuns } from './application/backup-runs';
import { BackupSchedules } from './application/backup-schedules';
import { BackupSigner } from './application/backup-signer';
import { BackupSources } from './application/backup-sources';
import { BackupTargetCommands } from './application/backup-target-commands';
import { BackupTargetConfirmation } from './application/backup-target-confirmation';
import { BackupUploads } from './application/backup-uploads';
import { RestoreTests } from './application/restore-tests';
import { VolumeRestores } from './application/volume-restores';
import { VolumeSchedules } from './application/volume-schedules';
import {
  BACKUP_ACTIONS,
  BACKUP_KEY_GENERATOR,
  BACKUP_SCHEDULE_STORE,
  BACKUP_SCHEDULER,
  BACKUP_STORAGE,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_TARGET_TESTER,
  BACKUP_TRANSACTION,
  BACKUP_WAKER,
  RESTORE_STORE,
  RESTORE_TEST_STORE,
} from './application/ports';
import { generateBackupKeys } from './infrastructure/age-keys';
import { BackupQueue } from './infrastructure/backup-queue';
import { BackupScheduleQueue } from './infrastructure/backup-schedule-queue';
import { BackupScheduleWorker } from './infrastructure/backup-schedule-worker';
import { BackupWorker } from './infrastructure/backup-worker';
import { PrismaBackupScheduleStore } from './infrastructure/prisma-backup-schedule.store';
import { PrismaBackupStore } from './infrastructure/prisma-backup.store';
import { PrismaBackupTargetStore } from './infrastructure/prisma-backup-target.store';
import { PrismaRestoreStore } from './infrastructure/prisma-restore.store';
import { PrismaRestoreTestStore } from './infrastructure/prisma-restore-test.store';
import { S3BackupStorage } from './infrastructure/s3-backup-storage';
import { S3TargetTester } from './infrastructure/s3-target-tester';
import { BackupController } from './interface/backup.controller';
import { BackupTargetController } from './interface/backup-target.controller';
import { VolumeBackupController } from './interface/volume-backup.controller';
import { VolumeRestoreController } from './interface/volume-restore.controller';

/** Connections to storages; the tests give one that trusts the storage under test. */
export const BACKUP_HTTPS = Symbol('BackupHttps');
export type BackupHttps = (timeoutMs?: number) => GuardedHttps;
/** How long a storage has to put the parts of an archive together. */
const COMPLETION_MS = 5 * 60_000;

/**
 * Backups of managed databases and of volumes (ADR 0038, section 6): their targets, how each one is made, and how
 * one is read back. What a restore does with it belongs to the module that owns the data.
 */
@Module({
  imports: [
    IdentityModule,
    TenantAccessModule,
    ConfirmationsModule,
    OperationsModule,
    // A backup copies a stored database, or a volume that a deployment made.
    ConnectionsModule,
    DeploymentsModule,
    // A restore in place deploys the application again.
    AppsModule,
    FleetModule,
    JobsModule,
  ],
  controllers: [
    BackupTargetController,
    BackupController,
    VolumeBackupController,
    VolumeRestoreController,
  ],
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
    { provide: RESTORE_STORE, useClass: PrismaRestoreStore },
    { provide: RESTORE_TEST_STORE, useClass: PrismaRestoreTestStore },
    BackupRestores,
    RestoreTests,
    VolumeRestores,
    { provide: BACKUP_ACTIONS, useExisting: AgentActions },
    BackupQueue,
    { provide: BACKUP_WAKER, useExisting: BackupQueue },
    { provide: BACKUP_SCHEDULE_STORE, useClass: PrismaBackupScheduleStore },
    BackupScheduleQueue,
    { provide: BACKUP_SCHEDULER, useExisting: BackupScheduleQueue },
    BackupAccess,
    BackupSources,
    BackupRequests,
    BackupRemovals,
    BackupConfirmation,
    BackupCancellations,
    BackupCommands,
    VolumeSchedules,
    BackupSchedules,
    BackupScheduleWorker,
    BackupSigner,
    BackupRuns,
    BackupWorker,
    { provide: BACKUP_KEY_GENERATOR, useValue: generateBackupKeys },
    { provide: BACKUP_TRANSACTION, useExisting: PrismaUnitOfWork },
  ],
  exports: [
    BackupWorker,
    BackupScheduleWorker,
    BACKUP_STORE,
    RESTORE_STORE,
    BackupRestores,
    BackupCancellations,
  ],
})
export class BackupsModule {}
