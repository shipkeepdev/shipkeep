import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiCreatedResponse, ApiHeader, ApiTags } from '@nestjs/swagger';

import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { AllowAccount } from '../../identity/interface/route-access';
import { LegalAcceptanceExempt } from '../../legal/interface/legal-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { ConfirmationCommands } from '../application/confirmation-commands';

import { ConfirmationIssuedDto, RequestAccountConfirmationDto } from './confirmation.dto';

/**
 * Confirmations of actions on the requester's own account (ADR 0037, section 8): a browser
 * session only, with Origin and CSRF, like every account mutation. No encrypted retry: a lost
 * response is answered with a new confirmation.
 */
@ApiTags('confirmations')
@ApiCookieAuth('session')
@Controller('auth/confirmations')
export class AccountConfirmationController {
  constructor(private readonly commands: ConfirmationCommands) {}

  @Post()
  @HttpCode(201)
  @AllowAccount()
  // Its only action is `account.delete`: GDPR rights never wait for new terms (ADR 0037).
  @LegalAcceptanceExempt()
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiCreatedResponse({ type: ConfirmationIssuedDto })
  async requestAccountConfirmation(
    @Req() request: IdentityRequest,
    @Body() body: RequestAccountConfirmationDto,
  ): Promise<ConfirmationIssuedDto> {
    const issued = await this.commands.issueForAccount(resourceContext(request), {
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
}
