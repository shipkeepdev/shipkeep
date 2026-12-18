import { Module } from '@nestjs/common';

import {
  ORGANIZATION_SUSPENSION_STORE,
  OrganizationSuspensions,
} from './application/organization-suspensions';
import { TenantAccess } from './application/tenant-access';
import { TENANT_ACCESS_STORE } from './application/tenant-access-store';
import { PrismaOrganizationSuspensionStore } from './infrastructure/prisma-organization-suspension.store';
import { PrismaTenantAccessStore } from './infrastructure/prisma-tenant-access.store';

/**
 * Read-side module independent of identity commands, avoiding a token/RBAC dependency cycle. It
 * also says whether an organization is suspended (ADR 0037), wherever new work starts.
 */
@Module({
  providers: [
    TenantAccess,
    { provide: TENANT_ACCESS_STORE, useClass: PrismaTenantAccessStore },
    OrganizationSuspensions,
    { provide: ORGANIZATION_SUSPENSION_STORE, useClass: PrismaOrganizationSuspensionStore },
  ],
  exports: [TenantAccess, OrganizationSuspensions],
})
export class TenantAccessModule {}
