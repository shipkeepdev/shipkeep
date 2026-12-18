import { Inject, Injectable } from '@nestjs/common';

import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  dayWindow,
  type Limit,
  ORGANIZATION_QUOTAS,
  type OrganizationQuota,
  remaining,
} from '../domain/quota';

import { LogVolume } from './log-volume';
import { OwnershipLimits } from './ownership-limits';
import { QUOTA_STORE, QUOTA_TRANSACTION, type QuotaStore, type QuotaTransaction } from './ports';
import { QuotaLimits } from './quota-limits';
import { RequestRates } from './request-rates';

const HOUR_MS = 3_600_000;

/** One quota of an organization: what it uses, and its limit, null for none. */
export interface QuotaUsage {
  readonly quota: OrganizationQuota;
  readonly used: number;
  readonly limit: Limit;
  readonly remaining: number | null;
  /** The registry: when its images were last measured. */
  readonly measuredAt?: Date | undefined;
  /** The logs: when today's volume was reached, and logs began to be dropped. */
  readonly reachedAt?: Date | undefined;
}

/**
 * What an organization uses of each quota, for its members (ADR 0037, section 6: "visible before
 * it bites"), and what an account may still create (section 7).
 */
@Injectable()
export class UsageQueries {
  constructor(
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly limits: QuotaLimits,
    private readonly logs: LogVolume,
    private readonly rates: RequestRates,
    private readonly ownership: OwnershipLimits,
    @Inject(QUOTA_STORE) private readonly store: QuotaStore,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
  ) {}

  /** Needs `organization.read`: servers, registry bytes, log bytes of the UTC day, deployments of the last hour, API requests of this minute. */
  organization(
    context: SecurityContext,
    organizationId: string,
    now = new Date(),
  ): Promise<QuotaUsage[]> {
    const target = { organizationId };
    return this.accounts.run(
      context,
      () =>
        this.transaction.runTenant(organizationId, async () => {
          await this.access.require(context.userId, 'organization.read', target);
          const limits = await this.limits.current(organizationId, now.getTime());
          const stored = await this.store.usage(organizationId);
          const reached = stored?.logVolumeReachedAt;
          const used: Record<OrganizationQuota, number> = {
            servers: await this.store.serversInUse(organizationId),
            registry: stored?.registryBytes ?? 0,
            logs: await this.logs.usedToday(organizationId, now),
            deployments: await this.store.deploymentsSince(
              organizationId,
              new Date(now.getTime() - HOUR_MS),
            ),
            api_requests: this.rates.used(organizationId, now.getTime()),
          };
          return ORGANIZATION_QUOTAS.map((quota) => ({
            quota,
            used: used[quota],
            limit: limits[quota],
            remaining: remaining(used[quota], limits[quota]),
            ...(quota === 'registry' && stored?.registryMeasuredAt
              ? { measuredAt: stored.registryMeasuredAt }
              : {}),
            ...(quota === 'logs' && reached && reached >= dayWindow(now).start
              ? { reachedAt: reached }
              : {}),
          }));
        }),
      { permission: 'organization.read', target },
    );
  }

  /** The organizations the caller owns, its limit, and how many more it may create. */
  allowance(
    context: SecurityContext,
  ): Promise<{ owned: number; limit: Limit; remaining: number | null }> {
    return this.accounts.run(context, () => this.ownership.allowance(context.userId));
  }
}
