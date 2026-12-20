import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, createEvent, InvalidInputError, type Permission } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { changeSince, type InstallationRead } from '../domain/github-webhook';

import { GithubRepositories } from './github-repositories';
import { INSTALLATION_AUDITED } from './github-webhooks';
import {
  GIT_TRANSACTION,
  GITHUB_API,
  GITHUB_APP_STORE,
  GITHUB_WEBHOOK_STORE,
  type GitTransaction,
  type GithubApi,
  type GithubAppStore,
  type GithubWebhookStore,
} from './ports';

/** Recording an installation is part of connecting the App: owners only, as its creation is. */
const MANAGE: Exclude<Permission, 'profile.read'> = 'integration.manage';

/**
 * The installation GitHub sends an owner back with (ADR 0031, #844). Its identifier comes in a URL
 * anyone can write, so it is only ever a question: the control plane asks GitHub for it as the
 * organization's App, and records what GitHub answers, never what the URL says. This does not
 * replace the App's events, it makes their delay or their loss harmless: whichever comes first is
 * applied and audited, and the other changes nothing.
 */
@Injectable()
export class GithubInstallations {
  constructor(
    @Inject(GITHUB_APP_STORE) private readonly store: GithubAppStore,
    @Inject(GITHUB_WEBHOOK_STORE) private readonly installations: GithubWebhookStore,
    @Inject(GITHUB_API) private readonly github: GithubApi,
    @Inject(GIT_TRANSACTION) private readonly transaction: GitTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
    private readonly repositories: GithubRepositories,
  ) {}

  async check(
    context: SecurityContext,
    organizationId: string,
    installationId: number,
    now = new Date(),
  ): Promise<InstallationRead> {
    const app = await this.scoped(context, organizationId, () =>
      this.store.credentials(organizationId),
    );
    if (!app)
      throw new ConflictError(
        'github_app_missing',
        'This organization has no GitHub App yet: create it from its integrations first.',
      );
    // GitHub is asked outside any transaction: its answer takes its time.
    const read = await this.github.installation(
      this.github.appJwt(app.appId, app.privateKey, now),
      app.appId,
      installationId,
      now,
    );
    if (!read)
      throw new InvalidInputError(
        'github_installation_unknown',
        'GitHub knows no such installation of this organization’s App.',
      );
    await this.scoped(context, organizationId, async () => {
      // Another App took its place while GitHub answered: this was an installation of the old one.
      if ((await this.installations.holdApp(organizationId)) !== app.appId)
        throw new ConflictError(
          'github_app_replaced',
          'The GitHub App of this organization was just replaced. Install the new one.',
        );
      const change = changeSince(
        read,
        await this.installations.lockInstallation(organizationId, installationId),
      );
      if (!(await this.installations.applyInstallation(organizationId, change, now))) return;
      await this.events.publish([
        createEvent({
          type: INSTALLATION_AUDITED[change.action],
          organizationId,
          actor: resourceActor(context),
          target: { type: 'github_installation', id: String(installationId) },
          payload: {
            installationId,
            accountLogin: change.accountLogin,
            accountType: change.accountType,
            repositorySelection: change.repositorySelection,
          },
          occurredAt: now,
        }),
      ]);
    });
    // The repositories may have just changed: the next listing asks GitHub.
    this.repositories.forget(organizationId);
    return read;
  }

  private scoped<T>(
    context: SecurityContext,
    organizationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const scope = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, MANAGE, scope);
        return this.transaction.runTenant(organizationId, work);
      },
      { permission: MANAGE, target: scope },
    );
  }
}
