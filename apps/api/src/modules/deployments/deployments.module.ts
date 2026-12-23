import { Module } from '@nestjs/common';

import { JobsModule } from '../../platform/jobs/jobs.module';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { AgentActions } from '../fleet/application/agent-actions';
import { FleetModule } from '../fleet/fleet.module';
import { AppsModule } from '../apps/apps.module';
import { GitModule } from '../git/git.module';
import { ConnectionsModule } from '../data/connections.module';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { IdentityModule } from '../identity/identity.module';
import { OperationsModule } from '../operations/operations.module';
import { OrganizationsModule } from '../organizations/organizations.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';
import { RegistriesModule } from '../registries/registries.module';
import { SecretsModule } from '../secrets/secrets.module';

import { AllocationObservations } from './application/allocation-observations';
import { ApplicationRoutes } from './application/application-routes';
import { ApplicationVolumes } from './application/application-volumes';
import { OrganizationVolumes } from './application/organization-volumes';
import { VolumeCommands } from './application/volume-commands';
import { VolumeRestoring } from './application/volume-restoring';
import { VOLUME_USAGE_STORE, VolumeUsage } from './application/volume-usage';
import { DatabaseApplications } from './application/database-applications';
import { DeploymentCommands } from './application/deployment-commands';
import { PushDeployments } from './application/push-deployments';
import { RepositoryLaunches } from './application/repository-launches';
import { RepositoryLaunchOperation } from './application/repository-launch-operation';
import { RepositoryLaunchRetry } from './application/repository-launch-retry';
import { SuspendedDeployments } from './application/suspended-deployments';
import { CommitStatuses } from './application/commit-statuses';
import { DeploymentPipeline } from './application/deployment-pipeline';
import { ExecSessions } from './application/exec-sessions';
import {
  ACTION_HISTORY,
  BUILD_TOKENS,
  IMAGE_NEEDS_STORE,
  RETENTION_STORE,
  SERVER_IMAGE_CLEANING,
  ACTION_QUEUE,
  COMMIT_STATUS_STORE,
  DEPLOYMENT_STEPS,
  DEPLOYMENT_STORE,
  DEPLOYMENT_TRANSACTION,
  DEPLOYMENT_WAKER,
  IMAGE_RESOLVER,
  OBSERVATION_STORE,
  PIPELINE_STORE,
  PRIVATE_ADDRESS_STORE,
  PRIVATE_NETWORK_STORE,
  VOLUME_COPIES,
  VOLUME_STORE,
} from './application/ports';
import { CommitStatusQueue } from './infrastructure/commit-status-queue';
import { PrismaCommitStatusStore } from './infrastructure/prisma-commit-status.store';
import { DeploymentQueue } from './infrastructure/deployment-queue';
import { DeploymentWorker } from './infrastructure/deployment-worker';
import { ImageRetention } from './application/image-retention';
import { ImageRetentionWorker } from './infrastructure/image-retention-worker';
import { PrismaRetentionStore } from './infrastructure/prisma-retention.store';
import { PrismaImageNeedsStore } from './infrastructure/prisma-image-needs.store';
import { ServerImages } from './application/server-images';
import { ServerImagesQueue } from './infrastructure/server-images-queue';
import { PushWorker } from './infrastructure/push-worker';
import { PrismaDeploymentStore } from './infrastructure/prisma-deployment.store';
import { PrismaDeploymentSteps } from './infrastructure/prisma-deployment-steps.store';
import { PrismaObservationStore } from './infrastructure/prisma-observation.store';
import { PrismaVolumeUsageStore } from './infrastructure/prisma-volume-usage.store';
import { PrismaPipelineStore } from './infrastructure/prisma-pipeline.store';
import { PrismaPrivateAddressStore } from './infrastructure/prisma-private-address.store';
import { PrivateAddresses } from './application/private-addresses';
import { WorkloadNetworks } from './application/workload-networks';
import { PrivateNetworkSets } from './application/private-network-sets';
import { PrismaPrivateNetworkStore } from './infrastructure/prisma-private-network.store';
import { PrismaVolumeStore } from './infrastructure/prisma-volume.store';
import { PrivateNetworkSetsQueue } from './infrastructure/private-network-sets-queue';
import { RegistryResolver } from './infrastructure/registry/registry-resolver';
import { DeploymentController } from './interface/deployment.controller';
import { ExecSessionController } from './interface/exec-session.controller';
import { ExecSocket } from './interface/exec-socket';
import { UntrackedContainers } from './application/untracked-containers';
import { NodeReplicasController } from './interface/node-replicas.controller';
import { OrganizationVolumesController } from './interface/organization-volumes.controller';
import { RepositoryLaunchController } from './interface/repository-launch.controller';
import { VolumesController } from './interface/volumes.controller';
import { QuotasModule } from '../quotas/quotas.module';
import { LegalModule } from '../legal/legal.module';

/** Releases, deployments and their pipeline (SPEC 4, 5.1; PLAN M3.4b2, M3.4c). */
@Module({
  imports: [
    IdentityModule,
    TenantAccessModule,
    QuotasModule,
    LegalModule,
    AppsModule,
    // A Git application's configuration is read again when a push deploys it.
    GitModule,
    SecretsModule,
    FleetModule,
    JobsModule,
    ConfirmationsModule,
    RegistriesModule,
    // The first shipkeep.yml of an application deployed in one click is a durable operation, and
    // what it needs is created with it (ADR 0039).
    OperationsModule,
    OrganizationsModule,
    // The databases a configuration refers to (ADR 0038).
    ConnectionsModule,
  ],
  controllers: [
    DeploymentController,
    NodeReplicasController,
    OrganizationVolumesController,
    VolumesController,
    ExecSessionController,
    RepositoryLaunchController,
  ],
  providers: [
    DeploymentCommands,
    UntrackedContainers,
    ExecSessions,
    ExecSocket,
    { provide: DEPLOYMENT_STORE, useClass: PrismaDeploymentStore },
    { provide: DEPLOYMENT_TRANSACTION, useExisting: PrismaUnitOfWork },
    { provide: IMAGE_RESOLVER, useFactory: () => new RegistryResolver() },
    { provide: PIPELINE_STORE, useClass: PrismaPipelineStore },
    { provide: PRIVATE_ADDRESS_STORE, useClass: PrismaPrivateAddressStore },
    PrivateAddresses,
    WorkloadNetworks,
    { provide: PRIVATE_NETWORK_STORE, useClass: PrismaPrivateNetworkStore },
    PrivateNetworkSets,
    PrivateNetworkSetsQueue,
    { provide: ACTION_QUEUE, useExisting: AgentActions },
    { provide: ACTION_HISTORY, useExisting: AgentActions },
    { provide: BUILD_TOKENS, useExisting: AgentActions },
    { provide: DEPLOYMENT_STEPS, useClass: PrismaDeploymentSteps },
    DeploymentQueue,
    { provide: DEPLOYMENT_WAKER, useExisting: DeploymentQueue },
    { provide: VOLUME_STORE, useClass: PrismaVolumeStore },
    ApplicationRoutes,
    ApplicationVolumes,
    DatabaseApplications,
    VolumeCommands,
    OrganizationVolumes,
    { provide: VOLUME_COPIES, useExisting: AgentActions },
    VolumeRestoring,
    DeploymentPipeline,
    SuspendedDeployments,
    { provide: OBSERVATION_STORE, useClass: PrismaObservationStore },
    AllocationObservations,
    { provide: VOLUME_USAGE_STORE, useClass: PrismaVolumeUsageStore },
    VolumeUsage,
    DeploymentWorker,
    PushDeployments,
    PushWorker,
    RepositoryLaunches,
    RepositoryLaunchOperation,
    RepositoryLaunchRetry,
    ImageRetention,
    ImageRetentionWorker,
    { provide: RETENTION_STORE, useClass: PrismaRetentionStore },
    CommitStatuses,
    CommitStatusQueue,
    { provide: COMMIT_STATUS_STORE, useClass: PrismaCommitStatusStore },
    { provide: IMAGE_NEEDS_STORE, useClass: PrismaImageNeedsStore },
    ServerImages,
    ServerImagesQueue,
    { provide: SERVER_IMAGE_CLEANING, useExisting: ServerImagesQueue },
  ],
  exports: [
    DEPLOYMENT_STORE,
    IMAGE_RESOLVER,
    // The deletion of a database asks it before it removes the volume (ADR 0038, section 8).
    VOLUME_COPIES,
    // Backups copy applications' volumes, and restores deploy them (ADR 0038, sections 6 and 7).
    VOLUME_STORE,
    VolumeRestoring,
    ApplicationVolumes,
    DEPLOYMENT_WAKER,
    // Managed databases are placed, addressed and run like replicas (ADR 0038).
    PIPELINE_STORE,
    PRIVATE_ADDRESS_STORE,
    OBSERVATION_STORE,
    WorkloadNetworks,
    DatabaseApplications,
    DeploymentWorker,
    PushWorker,
    ImageRetentionWorker,
    ServerImagesQueue,
    PrivateNetworkSetsQueue,
    CommitStatusQueue,
  ],
})
export class DeploymentsModule {}
