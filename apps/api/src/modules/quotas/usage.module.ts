import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { JobsModule } from '../../platform/jobs/jobs.module';
import { IdentityModule } from '../identity/identity.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';
import { RegistriesModule } from '../registries/registries.module';

import { RegistryUsage } from './application/registry-usage';
import { UsageQueries } from './application/usage-queries';
import { RegistryUsageQueue } from './infrastructure/registry-usage-queue';
import { QuotaRefusalInterceptor } from './interface/quota-refusal.interceptor';
import { AllowanceController, UsageController } from './interface/usage.controller';
import { QuotasModule } from './quotas.module';

/**
 * What reads and measures usage (ADR 0037, section 6): the routes that show it, the measure of the
 * registry, and the audit of routes' refusals. Apart from QuotasModule, on which the contexts that
 * check quotas depend, so that this one may depend on them.
 */
@Module({
  imports: [QuotasModule, IdentityModule, TenantAccessModule, RegistriesModule, JobsModule],
  controllers: [UsageController, AllowanceController],
  providers: [
    UsageQueries,
    RegistryUsage,
    RegistryUsageQueue,
    { provide: APP_INTERCEPTOR, useClass: QuotaRefusalInterceptor },
  ],
  exports: [RegistryUsage, RegistryUsageQueue],
})
export class QuotaUsageModule {}
