import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Req,
  Res,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiBearerAuth,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';
import type { Response } from 'express';

import { AppConfig } from '../../../platform/config/app-config';
import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { LegalAcceptanceExempt } from '../../legal/interface/legal-access';
import { legalDocumentDto, legalDocumentsDto } from '../../legal/interface/legal.dto';
import { AccountCommands } from '../application/account-commands';
import { IDENTITY_MAILER, type IdentityMailer } from '../application/identity-ports';
import { IDENTITY_THROTTLE, type IdentityThrottle } from '../application/identity-throttle';
import { SessionCommands } from '../application/session-commands';
import { AuthenticationError, normalizeEmail } from '../domain/identity-policy';

import {
  AuthOptionsDto,
  CurrentSessionDto,
  EmailDto,
  ResetPasswordDto,
  SessionDto,
  VerifyEmailDto,
  RegisterDto,
  sessionDto,
} from './identity.dto';
import { AllowAnonymous } from './identity.guard';
import { AllowApiToken } from './api-token-access';
import { IdentityAttemptLimit } from './identity-rate.guard';
import { IdentityReplayInterceptor } from './identity-replay.interceptor';
import { AllowAccount } from './route-access';
import { factorInput, LoginCredentialsDto } from './mfa.dto';
import {
  clearSessionCookies,
  clientIp,
  cookiePolicy,
  headerCredential,
  type IdentityRequest,
  authenticatedPrincipal,
  readCredential,
  setSessionCookies,
} from './session-http';

@ApiTags('identity')
@ApiHeader({
  name: 'Origin',
  description: 'Exact API_PUBLIC_URL origin; required for browser mutations.',
  required: false,
})
@Controller('auth')
@UseInterceptors(IdentityReplayInterceptor)
@AllowAccount()
export class IdentityController {
  constructor(
    private readonly accounts: AccountCommands,
    private readonly sessions: SessionCommands,
    private readonly config: AppConfig,
    @Inject(IDENTITY_THROTTLE) private readonly throttle: IdentityThrottle,
    @Inject(IDENTITY_MAILER) private readonly mailer: IdentityMailer,
    private readonly legal: LegalAcceptances,
  ) {}

  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Lowercase UUIDv4/v7. Reuses the same request result for five minutes.',
  })
  @Post('register')
  @HttpCode(202)
  @AllowAnonymous()
  @IdentityAttemptLimit('register')
  @ApiResponse({
    status: 202,
    description: 'Accepted. Existing accounts receive the same response.',
  })
  @ApiResponse({
    status: 409,
    description:
      'legal_version_changed: the installation sets terms, and `termsVersion` is not their current version.',
  })
  async register(@Body() body: RegisterDto): Promise<void> {
    await this.accounts.register(
      body.email,
      new Secret(body.password),
      body.name ?? null,
      new Date(),
      body.termsVersion,
    );
  }

  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Lowercase UUIDv4/v7. Reuses the same request result for five minutes.',
  })
  @Post('verification/request')
  @HttpCode(202)
  @AllowAnonymous()
  @IdentityAttemptLimit('email')
  @ApiResponse({ status: 202, description: 'Accepted regardless of account existence or status.' })
  async requestVerification(@Body() body: EmailDto): Promise<void> {
    await this.accounts.requestEmail(body.email, 'verify');
  }

  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Lowercase UUIDv4/v7. Reuses the same request result for five minutes.',
  })
  @Post('verify')
  @HttpCode(204)
  @AllowAnonymous()
  @IdentityAttemptLimit('verify')
  @ApiNoContentResponse()
  async verifyEmail(@Body() body: VerifyEmailDto): Promise<void> {
    await this.accounts.verifyEmail(new Secret(body.token), new Secret(body.password));
  }

  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Lowercase UUIDv4/v7. Reuses the same request result for five minutes.',
  })
  @Post('reset/request')
  @HttpCode(202)
  @AllowAnonymous()
  @IdentityAttemptLimit('email')
  @ApiResponse({ status: 202, description: 'Accepted regardless of account existence or status.' })
  async requestPasswordReset(@Body() body: EmailDto): Promise<void> {
    await this.accounts.requestEmail(body.email, 'reset');
  }

  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Lowercase UUIDv4/v7. Reuses the same request result for five minutes.',
  })
  @Post('reset')
  @HttpCode(204)
  @AllowAnonymous()
  @IdentityAttemptLimit('reset')
  @ApiNoContentResponse()
  async resetPassword(@Body() body: ResetPasswordDto): Promise<void> {
    await this.accounts.resetPassword(new Secret(body.token), new Secret(body.password));
  }

  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Lowercase UUIDv4/v7. Reuses the same request result for five minutes.',
  })
  @Post('login')
  @HttpCode(200)
  @AllowAnonymous()
  @IdentityAttemptLimit('login')
  @ApiOkResponse({ type: SessionDto })
  async login(
    @Body() body: LoginCredentialsDto,
    @Req() request: IdentityRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SessionDto> {
    const policy = cookiePolicy(this.config.get('API_PUBLIC_URL'));
    // Only a presented session cookie participates in rotation; unrelated cookies are ignored.
    const hasSession = request.headers.cookie
      ?.split(';')
      .some((value) => value.trim().startsWith(`${policy.name}=`));
    const grant = await this.sessions.login({
      email: body.email,
      password: new Secret(body.password),
      secondFactor: factorInput(body),
      ip: clientIp(request),
      userAgent: request.headers['user-agent'] ?? '',
      ...(hasSession ? { previous: readCredential(request.headers.cookie, policy.name) } : {}),
    });
    await this.throttle.succeeded(normalizeEmail(body.email), clientIp(request));
    setSessionCookies(response, grant, policy);
    return sessionDto(grant);
  }

  /**
   * Keeps an account whose deletion was asked, and signs it in (ADR 0037, section 8): the same
   * credentials as sign-in, the second factor included, under the same attempt limits.
   */
  @Post('account/keep')
  @HttpCode(200)
  @AllowAnonymous()
  @IdentityAttemptLimit('login')
  @ApiOkResponse({ type: SessionDto })
  async keepAccount(
    @Body() body: LoginCredentialsDto,
    @Req() request: IdentityRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SessionDto> {
    const policy = cookiePolicy(this.config.get('API_PUBLIC_URL'));
    const grant = await this.sessions.keep({
      email: body.email,
      password: new Secret(body.password),
      secondFactor: factorInput(body),
      ip: clientIp(request),
      userAgent: request.headers['user-agent'] ?? '',
    });
    await this.throttle.succeeded(normalizeEmail(body.email), clientIp(request));
    setSessionCookies(response, grant, policy);
    return sessionDto(grant);
  }

  /** Public: what the sign-in screens may offer. It says nothing about any account. */
  @Get('options')
  @AllowAnonymous()
  @ApiOkResponse({ type: AuthOptionsDto })
  options(): AuthOptionsDto {
    return { email: this.mailer.enabled, legal: legalDocumentsDto(this.legal.documents()) };
  }

  /** Open before the current terms are accepted: it says which documents to accept. */
  @Get('session')
  @AllowApiToken('profile.read')
  @LegalAcceptanceExempt()
  @ApiBearerAuth('apiToken')
  @ApiCookieAuth('session')
  @ApiOkResponse({ type: CurrentSessionDto })
  async session(@Req() request: IdentityRequest): Promise<CurrentSessionDto> {
    const user = authenticatedPrincipal(request);
    const pending = await this.legal.pending(user.userId);
    const { userId, email, displayName, expiresAt } = sessionDto(user);
    return {
      userId,
      email,
      displayName,
      expiresAt,
      pendingDocuments: pending.map(legalDocumentDto),
    };
  }

  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Lowercase UUIDv4/v7. Reuses the same request result for five minutes.',
  })
  @Post('logout')
  @AllowAnonymous()
  @IdentityAttemptLimit('token')
  @HttpCode(204)
  @ApiCookieAuth('session')
  @ApiNoContentResponse()
  @ApiHeader({
    name: 'X-Shipkeep-CSRF',
    required: true,
    description: 'CSRF cookie value bound to this session.',
  })
  async logout(
    @Req() request: IdentityRequest,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    // Authentication stays inside this handler so a committed logout can be replayed even
    // after revocation. The interceptor requires the same session and CSRF proof on retries.
    if (request.headers.authorization !== undefined) throw new AuthenticationError();
    const token = readCredential(
      request.headers.cookie,
      cookiePolicy(this.config.get('API_PUBLIC_URL')).name,
    );
    const { user } = await this.sessions.authenticate(
      token,
      headerCredential(request.headers['x-shipkeep-csrf']),
    );
    await this.sessions.logout(user.id, token);
    clearSessionCookies(response, cookiePolicy(this.config.get('API_PUBLIC_URL')));
  }
}
