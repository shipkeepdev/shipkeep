import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiCookieAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';
import type { Response } from 'express';

import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { factorInput } from '../../identity/interface/mfa.dto';
import { AllowWhileSuspended, RequireTenant } from '../../identity/interface/route-access';
import { DpaAcceptanceExempt, LegalAcceptanceExempt } from '../../legal/interface/legal-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { OrganizationPathDto } from '../../organizations/interface/resource.dto';
import { ExportTooSoon } from '../application/account-deletion';
import { OrganizationDeletion } from '../application/organization-deletion';
import { OrganizationExport } from '../application/organization-export';

import {
  DeletionRequestDto,
  DeletionScheduledDto,
  ExportRequestDto,
  OrganizationDeletionDto,
} from './privacy.dto';
import { streamExport } from './stream-export';

/**
 * Deleting an organization (ADR 0037, section 8, #255): its owners only, from a browser session
 * with Origin and CSRF, the password and the second factor. An API token reaches none of it.
 */
@ApiTags('organizations')
@ApiCookieAuth('session')
@Controller('organizations')
export class OrganizationPrivacyController {
  constructor(
    private readonly deletion: OrganizationDeletion,
    private readonly exports: OrganizationExport,
  ) {}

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
  // A suspended organization's owners may still export and delete it (ADR 0037, section 7).
  @AllowWhileSuspended()
  // Leaving never waits for a new DPA, nor for new terms: an account that alone owns the
  // organization deletes it before it deletes itself (ADR 0037, sections 8 and 9).
  @DpaAcceptanceExempt()
  @LegalAcceptanceExempt()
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

  /**
   * The organization's data as JSON Lines, one record a line (#710): owners only, one export an
   * hour. Never a secret value, a token, a hash or a key; what it leaves out is said in it.
   */
  @Post(':organizationId/export')
  @HttpCode(200)
  @RequireTenant('organization.delete', 'organization')
  // A suspended organization's owners may still export and delete it (ADR 0037, section 7).
  @AllowWhileSuspended()
  @DpaAcceptanceExempt()
  @LegalAcceptanceExempt()
  @IdentityAttemptLimit('mfa')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiProduces('application/x-ndjson')
  @ApiOkResponse({ description: 'The export, as JSON Lines.' })
  async exportOrganization(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
    @Body() body: ExportRequestDto,
    @Res() response: Response,
  ): Promise<void> {
    const now = new Date();
    try {
      await this.exports.authorize(
        resourceContext(request),
        path.organizationId,
        new Secret(body.password),
        factorInput(body),
        now,
      );
    } catch (error: unknown) {
      if (!(error instanceof ExportTooSoon)) throw error;
      response.setHeader('Retry-After', error.retryAfterSeconds);
      throw new HttpException('One export an hour. Try again later.', 429);
    }
    await streamExport(
      response,
      'application/x-ndjson',
      `shipkeep-organization-${path.organizationId}-${now.toISOString().slice(0, 10)}.jsonl`,
      this.exports.lines(path.organizationId, now),
    );
  }

  /** Cancels the deletion before its purge is due. */
  @Post(':organizationId/deletion/cancel')
  @HttpCode(204)
  @RequireTenant('organization.delete', 'organization')
  // A suspended organization's owners may still export and delete it (ADR 0037, section 7).
  @AllowWhileSuspended()
  @DpaAcceptanceExempt()
  @LegalAcceptanceExempt()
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
