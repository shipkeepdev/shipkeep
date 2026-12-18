import { Module } from '@nestjs/common';

import { AppConfig } from '../../platform/config/app-config';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';

import { LogVolume } from './application/log-volume';
import { OrganizationQuotas } from './application/organization-quotas';
import { OwnershipLimits } from './application/ownership-limits';
import {
  ACCOUNT_LIMIT_STORE,
  QUOTA_DEFAULTS,
  QUOTA_STORE,
  QUOTA_TRANSACTION,
  QUOTA_WINDOWS,
  type QuotaDefaults,
} from './application/ports';
import { QuotaLimits } from './application/quota-limits';
import { QuotaRefusals } from './application/quota-refusals';
import { RequestRates } from './application/request-rates';
import {
  PrismaAccountLimitStore,
  PrismaQuotaStore,
  PrismaQuotaWindows,
} from './infrastructure/prisma-quota.store';

/** The installation's limits, from its settings: each null when unset (ADR 0037). */
export function quotaDefaults(config: AppConfig): QuotaDefaults {
  return {
    organization: {
      servers: config.get('SHIPKEEP_QUOTA_SERVERS') ?? null,
      registry: config.get('SHIPKEEP_QUOTA_REGISTRY') ?? null,
      logs: config.get('SHIPKEEP_QUOTA_LOGS_PER_DAY') ?? null,
      deployments: config.get('SHIPKEEP_QUOTA_DEPLOYMENTS_PER_HOUR') ?? null,
      api_requests: config.get('SHIPKEEP_QUOTA_API_REQUESTS_PER_MINUTE') ?? null,
    },
    ownedOrganizations: config.get('SHIPKEEP_MAX_OWNED_ORGANIZATIONS') ?? null,
    organizationsPerNetworkPerDay: config.get('SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY') ?? null,
  };
}

/**
 * Quotas per organization and abuse limits (ADR 0037, sections 6 and 7): the checks the contexts
 * that admit work call, and what counts requests and logs. It depends on no other module, so that
 * identity, fleet, deployments, observability and organizations can all use it.
 */
@Module({
  providers: [
    { provide: QUOTA_DEFAULTS, useFactory: quotaDefaults, inject: [AppConfig] },
    { provide: QUOTA_TRANSACTION, useExisting: PrismaUnitOfWork },
    { provide: QUOTA_STORE, useClass: PrismaQuotaStore },
    { provide: QUOTA_WINDOWS, useClass: PrismaQuotaWindows },
    { provide: ACCOUNT_LIMIT_STORE, useClass: PrismaAccountLimitStore },
    QuotaLimits,
    OrganizationQuotas,
    QuotaRefusals,
    RequestRates,
    LogVolume,
    OwnershipLimits,
  ],
  exports: [
    QUOTA_DEFAULTS,
    QUOTA_STORE,
    QUOTA_TRANSACTION,
    QuotaLimits,
    OrganizationQuotas,
    QuotaRefusals,
    RequestRates,
    LogVolume,
    OwnershipLimits,
  ],
})
export class QuotasModule {}
