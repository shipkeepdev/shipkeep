import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { LegalAcceptanceExempt } from '../../legal/interface/legal-access';
import { AcceptTermsDto } from '../../legal/interface/legal.dto';
import { TermsAcceptanceCommands } from '../application/terms-acceptance-commands';

import { IdentityAttemptLimit } from './identity-rate.guard';
import { AllowAccount } from './route-access';
import { clientIp, type IdentityRequest, principal } from './session-http';

/**
 * The account accepts the current terms (ADR 0037, section 9). A person accepts, so a browser
 * session only: an API token never does. Open while the terms wait for acceptance, naturally.
 */
@ApiTags('identity')
@ApiCookieAuth('session')
@Controller('auth/legal')
@AllowAccount()
export class TermsAcceptanceController {
  constructor(private readonly commands: TermsAcceptanceCommands) {}

  @Post('accept')
  @HttpCode(204)
  @IdentityAttemptLimit('api')
  @LegalAcceptanceExempt()
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiNoContentResponse({
    description: 'Accepted, or already accepted: each version is recorded once.',
  })
  @ApiResponse({
    status: 409,
    description:
      'legal_version_changed: not the current version, or the installation sets no terms.',
  })
  async acceptTerms(@Req() request: IdentityRequest, @Body() body: AcceptTermsDto): Promise<void> {
    const user = principal(request);
    await this.commands.accept(
      {
        userId: user.userId,
        securityVersion: user.securityVersion,
        ip: clientIp(request),
        userAgent: request.headers['user-agent'] ?? '',
      },
      body.version,
    );
  }
}
