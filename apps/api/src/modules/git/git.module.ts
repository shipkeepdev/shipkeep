import { Module } from '@nestjs/common';

import { JobsModule } from '../../platform/jobs/jobs.module';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ConfirmationsModule } from '../confirmations/confirmations.module';
import { IdentityModule } from '../identity/identity.module';
import { LegalModule } from '../legal/legal.module';
import { REPOSITORY_SOURCE } from '../apps/application/ports';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { GithubAppCommands } from './application/github-app-commands';
import { GithubAppConfirmationTarget } from './application/github-app-confirmation-target';
import { GithubInstallations } from './application/github-installations';
import { GithubRepositories } from './application/github-repositories';
import { GithubSources } from './application/github-sources';
import { GithubWebhooks } from './application/github-webhooks';
import {
  GIT_TRANSACTION,
  GITHUB_API,
  GITHUB_APP_STORE,
  GITHUB_MANIFESTS,
  GITHUB_PUSHES,
  GITHUB_WEBHOOK_STORE,
} from './application/ports';
import { GithubApiClient } from './infrastructure/github-api.client';
import { GithubManifestClient } from './infrastructure/github-manifest.client';
import { GithubPushQueue } from './infrastructure/github-push-queue';
import { PrismaGithubAppStore } from './infrastructure/prisma-github-app.store';
import { PrismaGithubWebhookStore } from './infrastructure/prisma-github-webhook.store';
import { GithubAppController } from './interface/github-app.controller';
import { GithubWebhookController } from './interface/github-webhook.controller';

/**
 * Git providers (ADR 0031): for now, an organization's GitHub App, its webhooks, and the reading of
 * a Git application's configuration from its repository.
 */
@Module({
  imports: [IdentityModule, TenantAccessModule, JobsModule, LegalModule, ConfirmationsModule],
  controllers: [GithubAppController, GithubWebhookController],
  providers: [
    GithubAppCommands,
    GithubAppConfirmationTarget,
    GithubInstallations,
    GithubRepositories,
    GithubSources,
    { provide: REPOSITORY_SOURCE, useExisting: GithubSources },
    { provide: GITHUB_API, useFactory: () => new GithubApiClient() },
    GithubWebhooks,
    GithubPushQueue,
    { provide: GITHUB_PUSHES, useExisting: GithubPushQueue },
    { provide: GITHUB_WEBHOOK_STORE, useClass: PrismaGithubWebhookStore },
    { provide: GITHUB_APP_STORE, useClass: PrismaGithubAppStore },
    { provide: GITHUB_MANIFESTS, useFactory: () => new GithubManifestClient() },
    { provide: GIT_TRANSACTION, useExisting: PrismaUnitOfWork },
  ],
  // Applications read their configuration from their repository through it.
  exports: [REPOSITORY_SOURCE],
})
export class GitModule {}
