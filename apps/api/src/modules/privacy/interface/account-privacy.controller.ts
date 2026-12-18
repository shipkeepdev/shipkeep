import { Body, Controller, HttpCode, HttpException, Post, Req, Res } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiCookieAuth,
  ApiHeader,
  ApiOkResponse,
  ApiProduces,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';
import type { Response } from 'express';

import { AppConfig } from '../../../platform/config/app-config';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { factorInput } from '../../identity/interface/mfa.dto';
import { AllowAccount } from '../../identity/interface/route-access';
import { LegalAcceptanceExempt } from '../../legal/interface/legal-access';
import {
  clearSessionCookies,
  cookiePolicy,
  type IdentityRequest,
  resourceContext,
} from '../../identity/interface/session-http';
import { AccountDeletion, ExportTooSoon } from '../application/account-deletion';
import { AccountExport } from '../application/account-export';

import { DeletionRequestDto, DeletionScheduledDto, ExportRequestDto } from './privacy.dto';
import { streamExport } from './stream-export';

/**
 * Deleting and exporting one's own account (ADR 0037, section 8, #709): a browser session with
 * Origin and CSRF, the password and the second factor. An API token reaches neither.
 */
@ApiTags('identity')
@ApiCookieAuth('session')
@ApiHeader({ name: 'Origin', required: true })
@ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
@Controller('auth/account')
@AllowAccount()
export class AccountPrivacyController {
  constructor(
    private readonly deletion: AccountDeletion,
    private readonly exports: AccountExport,
    private readonly config: AppConfig,
  ) {}

  /**
   * Asks for the account's deletion, with a confirmation of `account.delete` for its address. The
   * account is `deleting` at once and purged seven days later; signing in until then offers to
   * keep it (`POST /auth/account/keep`).
   */
  @Post('delete')
  @HttpCode(202)
  // GDPR rights never wait for new terms (ADR 0037, section 9).
  @LegalAcceptanceExempt()
  @IdentityAttemptLimit('mfa')
  @ApiAcceptedResponse({ type: DeletionScheduledDto })
  async deleteAccount(
    @Req() request: IdentityRequest,
    @Body() body: DeletionRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DeletionScheduledDto> {
    const { purgeAt } = await this.deletion.request(
      resourceContext(request),
      new Secret(body.password),
      factorInput(body),
      new Secret(body.confirmation),
    );
    // Every session of the account ended: this browser's too.
    clearSessionCookies(response, cookiePolicy(this.config.get('API_PUBLIC_URL')));
    return { purgeAt: purgeAt.toISOString() };
  }

  /**
   * The account's own data, as one JSON document, one export an hour. Never a secret, a token, a
   * hash or a key; what it leaves out is said in it.
   */
  @Post('export')
  @HttpCode(200)
  @LegalAcceptanceExempt()
  @IdentityAttemptLimit('mfa')
  @ApiProduces('application/json')
  @ApiOkResponse({ description: 'The export, as a JSON document.' })
  async exportAccount(
    @Req() request: IdentityRequest,
    @Body() body: ExportRequestDto,
    @Res() response: Response,
  ): Promise<void> {
    const context = resourceContext(request);
    const now = new Date();
    try {
      await this.deletion.authorizeExport(
        context,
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
      'application/json',
      `shipkeep-account-${now.toISOString().slice(0, 10)}.json`,
      this.exports.document(context.userId, now),
    );
  }
}
