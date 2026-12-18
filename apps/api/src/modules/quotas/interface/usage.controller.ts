import { Controller, Get, Param, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { AllowAccount, RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { OrganizationPathDto } from '../../organizations/interface/resource.dto';
import { UsageQueries } from '../application/usage-queries';

import { OrganizationAllowanceDto, OrganizationUsageDto, organizationUsageDto } from './usage.dto';

/** An organization's quotas and their usage (ADR 0037, section 6). */
@ApiTags('organizations')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class UsageController {
  constructor(private readonly usage: UsageQueries) {}

  @Get(':organizationId/usage')
  @RequireTenant('organization.read', 'organization')
  @AllowApiToken('organization.read')
  @ApiBearerAuth('apiToken')
  @ApiOkResponse({ type: OrganizationUsageDto })
  async organizationUsage(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
  ): Promise<OrganizationUsageDto> {
    return organizationUsageDto(
      await this.usage.organization(resourceContext(request), path.organizationId),
    );
  }
}

/** What the signed-in account may still create (ADR 0037, section 7). */
@ApiTags('organizations')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('account')
export class AllowanceController {
  constructor(private readonly usage: UsageQueries) {}

  @Get('organization-allowance')
  @AllowAccount()
  @ApiOkResponse({ type: OrganizationAllowanceDto })
  allowance(@Req() request: IdentityRequest): Promise<OrganizationAllowanceDto> {
    return this.usage.allowance(resourceContext(request));
  }
}
