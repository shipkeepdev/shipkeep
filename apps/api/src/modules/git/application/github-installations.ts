import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConflictError, createEvent, InvalidInputError, type Permission } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { appMissing } from '../domain/github-app';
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
 * anyone can write, so it is only ever a question: the control plane asks GitHub for it as each of
 * the organization's Apps (ADR 0042), and records what GitHub answers, never what the URL says.
 * GitHub answers an App about its own installations only. This does not replace the Apps' events, it
 * makes their delay or their loss harmless: whichever comes first is applied and audited, and the
 * other changes nothing.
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
    const asked = await this.scoped(context, organizationId, async () => {
      const known = (await this.store.installations(organizationId)).find(
        (installation) => installation.installationId === installationId,
      );
      if (known) return [known.appId];
      // The latest App first: it is the one an owner has just installed, most often.
      return (await this.store.apps(organizationId)).map(({ appId }) => appId).reverse();
    });
    if (asked.length === 0) throw appMissing();
    const { appId, read } = await this.ask(organizationId, asked, installationId, now);
    await this.scoped(context, organizationId, async () => {
      // The App went while GitHub answered, and its installations with it.
      if (!(await this.installations.holdApp(organizationId, appId)))
        throw new ConflictError(
          'github_app_replaced',
          'This GitHub App was just replaced or removed. Install the one in place.',
        );
      const change = changeSince(
        read,
        await this.installations.lockInstallation(organizationId, installationId),
      );
      if (!(await this.installations.applyInstallation(organizationId, appId, change, now))) return;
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

  /**
   * The App GitHub answers for, and what it answers, asked outside any transaction: its answer takes
   * its time. An App that GitHub refuses, or does not answer for, is why nothing was found only when
   * no other has the installation.
   */
  private async ask(
    organizationId: string,
    appIds: readonly number[],
    installationId: number,
    now: Date,
  ): Promise<{ appId: number; read: InstallationRead }> {
    let failure: ConflictError | ServiceUnavailableException | undefined;
    for (const appId of appIds)
      try {
        const app = await this.transaction.runTenant(organizationId, () =>
          this.store.credentials(organizationId, appId),
        );
        if (!app) continue;
        const jwt = this.github.appJwt(appId, app.privateKey, now);
        const read = await this.github.installation(jwt, appId, installationId, now);
        if (read) return { appId, read };
      } catch (error: unknown) {
        if (!(error instanceof ConflictError || error instanceof ServiceUnavailableException))
          throw error;
        failure ??= error;
      }
    throw (
      failure ??
      new InvalidInputError(
        'github_installation_unknown',
        'GitHub knows no such installation of this organization’s Apps.',
      )
    );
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
