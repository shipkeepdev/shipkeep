import { Module } from '@nestjs/common';

import {
  CONTROL_PLANE_HOST,
  controlPlaneHostProvider,
} from '../../platform/config/control-plane-host';
import { DnsDomainResolver, DOMAIN_RESOLVER } from '../../platform/net/domain-resolver';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { FleetModule } from '../fleet/fleet.module';
import { GitModule } from '../git/git.module';
import { IdentityModule } from '../identity/identity.module';
import { OperationsModule } from '../operations/operations.module';
import { OrganizationsModule } from '../organizations/organizations.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { ApplicationCommands } from './application/application-commands';
import { ConfigChangeOperation } from './application/config-change-operation';
import { RepositoryConfigs } from './application/repository-configs';
import { RepositoryConnections } from './application/repository-connections';
import { RepositoryProposalQueries } from './application/repository-proposals';
import { ApplicationConfirmationTarget } from './application/application-confirmation-target';
import { DomainCertificates } from './application/domain-certificates';
import { EnvironmentClone } from './application/environment-clone';
import {
  APPLICATION_STORE,
  APPLICATION_TRANSACTION,
  DOMAIN_CERTIFICATE_STORE,
} from './application/ports';
import { PrismaApplicationStore } from './infrastructure/prisma-application.store';
import { PrismaDomainCertificateStore } from './infrastructure/prisma-domain-certificate.store';
import { ApplicationController } from './interface/application.controller';

/** Applications (SPEC 4, PLAN M3.4b). The store is exported for the deployments context. */
@Module({
  imports: [
    IdentityModule,
    TenantAccessModule,
    ConfirmationsModule,
    FleetModule,
    OrganizationsModule,
    // A Git application's configuration is read from its repository.
    GitModule,
    // A change written to it is a durable external operation (ADR 0036, #600).
    OperationsModule,
  ],
  controllers: [ApplicationController],
  providers: [
    ApplicationCommands,
    RepositoryConfigs,
    RepositoryConnections,
    RepositoryProposalQueries,
    ConfigChangeOperation,
    EnvironmentClone,
    ApplicationConfirmationTarget,
    DomainCertificates,
    { provide: APPLICATION_STORE, useClass: PrismaApplicationStore },
    { provide: DOMAIN_CERTIFICATE_STORE, useClass: PrismaDomainCertificateStore },
    { provide: APPLICATION_TRANSACTION, useExisting: PrismaUnitOfWork },
    { provide: DOMAIN_RESOLVER, useClass: DnsDomainResolver },
    controlPlaneHostProvider,
  ],
  // ApplicationCommands applies a pushed configuration for the deployments context.
  exports: [APPLICATION_STORE, CONTROL_PLANE_HOST, ApplicationCommands],
})
export class AppsModule {}
