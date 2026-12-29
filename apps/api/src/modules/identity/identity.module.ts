import { Module, type OnModuleInit } from '@nestjs/common';
import { APP_GUARD, HttpAdapterHost } from '@nestjs/core';

import { AppConfig } from '../../platform/config/app-config';
import { JobsModule } from '../../platform/jobs/jobs.module';
import { LegalModule } from '../legal/legal.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';
import { QuotasModule } from '../quotas/quotas.module';

import { AccountCommands } from './application/account-commands';
import { AccountMutationAuthority } from './application/account-mutation-authority';
import { AccountSessionCommands } from './application/account-session-commands';
import { ApiTokenCommands } from './application/api-token-commands';
import { ProjectApiTokenCommands } from './application/project-api-token-commands';
import { ProjectApiTokenController } from './interface/project-api-token.controller';
import { ProfileController } from './interface/profile.controller';
import { ApiTokenAuthentication } from './application/api-token-authentication';
import { API_TOKEN_AUTHORITY } from './application/api-token-authority';
import { LiveApiTokenAuthority } from './application/live-api-token-authority';
import { API_TOKEN_LABELS } from './application/api-token-labels';
import { API_TOKEN_STORE } from './application/api-token-store';
import { PrismaApiTokenLabels } from './infrastructure/prisma-api-token-labels';
import { PrismaApiTokenStore } from './infrastructure/prisma-api-token.store';
import {
  IDENTITY_MAILER,
  IDENTITY_SECRETS,
  OPERATOR_NOTICES,
  PASSWORD_HASHER,
} from './application/identity-ports';
import { IDENTITY_RETENTION_STORE, IdentityRetention } from './application/identity-retention';
import { IDENTITY_STORE } from './application/identity-store';
import { IDENTITY_THROTTLE } from './application/identity-throttle';
import { OperatorAccountCommands } from './application/operator-account-commands';
import { ProfileCommands } from './application/profile-commands';
import { SessionCommands } from './application/session-commands';
import { MFA_CRYPTO } from './application/mfa-crypto';
import { MfaCommands } from './application/mfa-commands';
import { MfaQuery } from './application/mfa-query';
import { MfaController } from './interface/mfa.controller';
import { AccountSessionController } from './interface/account-session.controller';
import { ApiTokenController, CurrentApiTokenController } from './interface/api-token.controller';
import { MfaProof } from './application/mfa-proof';
import { MFA_STORE } from './application/mfa-store';
import { EnvelopeMfaCrypto } from './infrastructure/envelope-mfa-crypto';
import { PrismaMfaStore } from './infrastructure/prisma-mfa.store';
import { IdentityMailWorker } from './infrastructure/identity-mail-worker';
import { IdentityRetentionWorker } from './infrastructure/identity-retention-worker';
import { hashToken, issueToken, matchesTokenHash } from './infrastructure/identity-secrets';
import { PasswordHasher } from './infrastructure/password-hasher';
import { PrivateIdentityReplay } from './infrastructure/private-identity-replay';
import { IdentityReplayInterceptor } from './interface/identity-replay.interceptor';
import { PrismaIdentityRetentionStore } from './infrastructure/prisma-identity-retention.store';
import { PrismaIdentityStore } from './infrastructure/prisma-identity.store';
import { PrismaIdentityThrottle } from './infrastructure/prisma-identity-throttle';
import { IDENTITY_DELIVERY, PrivateIdentityMail } from './infrastructure/private-identity-mail';
import { SmtpIdentityDelivery } from './infrastructure/smtp-identity-delivery';
import { IdentityController } from './interface/identity.controller';
import { TermsAcceptanceCommands } from './application/terms-acceptance-commands';
import { TermsAcceptanceController } from './interface/terms-acceptance.controller';
import { IdentityGuard } from './interface/identity.guard';
import { IdentityRateGuard } from './interface/identity-rate.guard';

@Module({
  imports: [JobsModule, TenantAccessModule, LegalModule, QuotasModule],
  controllers: [
    IdentityController,
    MfaController,
    ApiTokenController,
    CurrentApiTokenController,
    ProjectApiTokenController,
    AccountSessionController,
    ProfileController,
    TermsAcceptanceController,
  ],
  providers: [
    AccountCommands,
    AccountMutationAuthority,
    AccountSessionCommands,
    ApiTokenCommands,
    ProjectApiTokenCommands,
    ApiTokenAuthentication,
    { provide: API_TOKEN_STORE, useClass: PrismaApiTokenStore },
    { provide: API_TOKEN_LABELS, useClass: PrismaApiTokenLabels },
    { provide: API_TOKEN_AUTHORITY, useClass: LiveApiTokenAuthority },
    SessionCommands,
    MfaProof,
    MfaCommands,
    MfaQuery,
    { provide: MFA_CRYPTO, useClass: EnvelopeMfaCrypto },
    { provide: MFA_STORE, useClass: PrismaMfaStore },
    PrivateIdentityMail,
    PrivateIdentityReplay,
    IdentityReplayInterceptor,
    IdentityMailWorker,
    { provide: IDENTITY_STORE, useClass: PrismaIdentityStore },
    IdentityRetention,
    IdentityRetentionWorker,
    { provide: IDENTITY_RETENTION_STORE, useClass: PrismaIdentityRetentionStore },
    OperatorAccountCommands,
    ProfileCommands,
    TermsAcceptanceCommands,
    { provide: PASSWORD_HASHER, useClass: PasswordHasher },
    {
      provide: IDENTITY_SECRETS,
      useValue: { issue: issueToken, hash: hashToken, matches: matchesTokenHash },
    },
    { provide: IDENTITY_MAILER, useExisting: PrivateIdentityMail },
    { provide: OPERATOR_NOTICES, useExisting: PrivateIdentityMail },
    { provide: IDENTITY_DELIVERY, useClass: SmtpIdentityDelivery },
    { provide: IDENTITY_THROTTLE, useClass: PrismaIdentityThrottle },
    { provide: APP_GUARD, useClass: IdentityGuard },
    { provide: APP_GUARD, useClass: IdentityRateGuard },
  ],
  exports: [
    AccountMutationAuthority,
    // The audit log names the tokens that acted.
    API_TOKEN_LABELS,
    IdentityReplayInterceptor,
    IdentityRetention,
    IdentityRetentionWorker,
    SessionCommands,
    // The operator's suspension notices (ADR 0037), through the same encrypted mail queue.
    OPERATOR_NOTICES,
  ],
})
export class IdentityModule implements OnModuleInit {
  constructor(
    private readonly config: AppConfig,
    private readonly worker: IdentityMailWorker,
    private readonly http: HttpAdapterHost,
  ) {}

  async onModuleInit(): Promise<void> {
    // On hold, nothing leaves: what is queued is sent once, by the release that opens (ADR 0028).
    if (this.config.get('SHIPKEEP_HOLD')) return;
    if (shouldDeliverMail(this.config.get('SMTP_HOST'), this.http)) await this.worker.start();
  }
}

/**
 * Whether this process delivers the queued mail. An installation without SMTP sends none
 * (ADR 0020). And only the control plane that serves requests does: a standalone context, such
 * as the operator's command line, has no HTTP server. It must not take mail jobs from the
 * control plane that runs beside it, and a queue that cannot start must not stop its command.
 */
export function shouldDeliverMail(
  smtpHost: string | undefined,
  http: Pick<HttpAdapterHost, 'httpAdapter'>,
): boolean {
  // Not a redundant check: a standalone context has the host and no adapter in it.
  return Boolean(smtpHost) && Boolean(http.httpAdapter as unknown);
}
