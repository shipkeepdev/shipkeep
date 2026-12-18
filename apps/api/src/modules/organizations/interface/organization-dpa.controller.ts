import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { DpaAcceptanceExempt } from '../../legal/interface/legal-access';
import {
  AcceptDpaDto,
  legalDocumentDto,
  OrganizationDpaDto,
} from '../../legal/interface/legal.dto';
import { OrganizationDpaCommands } from '../application/organization-dpa-commands';

import { OrganizationPathDto } from './resource.dto';

/**
 * An organization's data processing agreement (ADR 0037, section 9): its members read whether the
 * current version is accepted, and an owner accepts it, from a browser session.
 */
@ApiTags('organizations')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class OrganizationDpaController {
  constructor(private readonly commands: OrganizationDpaCommands) {}

  @Get(':organizationId/dpa')
  @RequireTenant('organization.read', 'organization')
  @ApiOkResponse({ type: OrganizationDpaDto })
  async organizationDpa(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
  ): Promise<OrganizationDpaDto> {
    const status = await this.commands.status(resourceContext(request), path.organizationId);
    return {
      dpa: status.dpa ? legalDocumentDto(status.dpa) : null,
      accepted: status.accepted,
      canAccept: status.canAccept,
    };
  }

  /** Owners only: the DPA is the organization's contract with the operator, like its billing. */
  @Post(':organizationId/dpa/accept')
  @HttpCode(204)
  @RequireTenant('billing.manage', 'organization')
  @DpaAcceptanceExempt()
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiNoContentResponse({
    description: 'Accepted for the organization, or already accepted: once per version.',
  })
  @ApiResponse({
    status: 409,
    description: 'legal_version_changed: not the current version, or no DPA is set.',
  })
  async acceptOrganizationDpa(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
    @Body() body: AcceptDpaDto,
  ): Promise<void> {
    await this.commands.accept(resourceContext(request), path.organizationId, body.version);
  }
}
