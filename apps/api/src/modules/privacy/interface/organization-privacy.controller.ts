import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiCookieAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { factorInput } from '../../identity/interface/mfa.dto';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { OrganizationPathDto } from '../../organizations/interface/resource.dto';
import { OrganizationDeletion } from '../application/organization-deletion';

import {
  DeletionRequestDto,
  DeletionScheduledDto,
  ExportRequestDto,
  OrganizationDeletionDto,
} from './privacy.dto';

/**
 * Deleting an organization (ADR 0037, section 8, #255): its owners only, from a browser session
 * with Origin and CSRF, the password and the second factor. An API token reaches none of it.
 */
@ApiTags('organizations')
@ApiCookieAuth('session')
@Controller('organizations')
export class OrganizationPrivacyController {
  constructor(private readonly deletion: OrganizationDeletion) {}

  /** Whether the organization is being deleted, and when it is purged. */
  @Get(':organizationId/deletion')
  @RequireTenant('organization.read', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: OrganizationDeletionDto })
  async organizationDeletion(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
  ): Promise<OrganizationDeletionDto> {
    const state = await this.deletion.state(resourceContext(request), path.organizationId);
    return {
      requestedAt: state.deletionRequestedAt?.toISOString() ?? null,
      purgeAt: state.purgeAt?.toISOString() ?? null,
    };
  }

  /**
   * Asks for the organization's deletion, with a confirmation of `organization.delete` for its
   * slug. Refused while a server is enrolled. Purged seven days later unless an owner cancels.
   */
  @Post(':organizationId/delete')
  @HttpCode(202)
  @RequireTenant('organization.delete', 'organization')
  @IdentityAttemptLimit('mfa')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiAcceptedResponse({ type: DeletionScheduledDto })
  async deleteOrganization(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
    @Body() body: DeletionRequestDto,
  ): Promise<DeletionScheduledDto> {
    const { purgeAt } = await this.deletion.request(
      resourceContext(request),
      path.organizationId,
      new Secret(body.password),
      factorInput(body),
      new Secret(body.confirmation),
    );
    return { purgeAt: purgeAt.toISOString() };
  }

  /** Cancels the deletion before its purge is due. */
  @Post(':organizationId/deletion/cancel')
  @HttpCode(204)
  @RequireTenant('organization.delete', 'organization')
  @IdentityAttemptLimit('mfa')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiNoContentResponse()
  async cancelOrganizationDeletion(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
    @Body() body: ExportRequestDto,
  ): Promise<void> {
    await this.deletion.cancel(
      resourceContext(request),
      path.organizationId,
      new Secret(body.password),
      factorInput(body),
    );
  }
}
