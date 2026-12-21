import { Body, Controller, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiTags,
} from '@nestjs/swagger';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { AllowWhileSuspended, RequireTenant } from '../../identity/interface/route-access';
import { DpaAcceptanceExempt, LegalAcceptanceExempt } from '../../legal/interface/legal-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { ConfirmationCommands } from '../application/confirmation-commands';

import {
  ConfirmationIssuedDto,
  ConfirmationPathDto,
  EnvironmentConfirmationPathDto,
  RequestConfirmationDto,
} from './confirmation.dto';

/**
 * Any member may ask; the command then requires the action's own permission (for a token, also
 * in its scopes). No encrypted retry: a lost response is answered with a new confirmation.
 */
@ApiTags('confirmations')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@Controller('organizations')
export class ConfirmationController {
  constructor(private readonly commands: ConfirmationCommands) {}

  /**
   * Open while the organization waits for its DPA: a confirmation changes nothing by itself, and
   * removing a server, which needs one, is how an organization leaves.
   */
  @Post(':organizationId/confirmations')
  @HttpCode(201)
  @RequireTenant('organization.read', 'organization')
  // Open while the organization is suspended, and while the account has new terms to accept, for
  // its deletion's confirmation alone: the command refuses every other action then (ADR 0037,
  // sections 7 and 9).
  @AllowWhileSuspended()
  @DpaAcceptanceExempt()
  @LegalAcceptanceExempt()
  @AllowApiToken('organization.read')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: false, description: 'Required for session requests.' })
  @ApiHeader({
    name: 'X-Shipkeep-CSRF',
    required: false,
    description: 'Required for session requests.',
  })
  @ApiCreatedResponse({ type: ConfirmationIssuedDto })
  async requestConfirmation(
    @Req() request: IdentityRequest,
    @Param() path: ConfirmationPathDto,
    @Body() body: RequestConfirmationDto,
  ): Promise<ConfirmationIssuedDto> {
    const issued = await this.commands.issue(resourceContext(request), {
      organizationId: path.organizationId,
      action: body.action,
      target: body.target,
      typedName: body.name,
    });
    return {
      id: issued.id,
      token: issued.token.expose(),
      expiresAt: issued.expiresAt.toISOString(),
    };
  }

  /**
   * The same for an action of an environment, on that environment's route (#908): an API token
   * scoped to the environment, which can hold `database.delete` or `volume.delete` but never the
   * organization's `organization.read`, reaches it. The target must live in that environment; the
   * action's own permission is checked there, for the token as for the account.
   */
  @Post(':organizationId/projects/:projectId/environments/:environmentId/confirmations')
  @HttpCode(201)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: false, description: 'Required for session requests.' })
  @ApiHeader({
    name: 'X-Shipkeep-CSRF',
    required: false,
    description: 'Required for session requests.',
  })
  @ApiCreatedResponse({ type: ConfirmationIssuedDto })
  async requestEnvironmentConfirmation(
    @Req() request: IdentityRequest,
    @Param() path: EnvironmentConfirmationPathDto,
    @Body() body: RequestConfirmationDto,
  ): Promise<ConfirmationIssuedDto> {
    const issued = await this.commands.issue(resourceContext(request), {
      organizationId: path.organizationId,
      action: body.action,
      target: body.target,
      typedName: body.name,
      environment: { projectId: path.projectId, environmentId: path.environmentId },
    });
    return {
      id: issued.id,
      token: issued.token.expose(),
      expiresAt: issued.expiresAt.toISOString(),
    };
  }
}
