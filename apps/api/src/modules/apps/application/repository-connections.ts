import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, createEvent, NotFoundError, type Permission } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import type { Application, ApplicationTarget } from '../domain/application';

import {
  APPLICATION_STORE,
  APPLICATION_TRANSACTION,
  type ApplicationStore,
  type ApplicationTransaction,
  type ConnectedApplication,
  REPOSITORY_SOURCE,
  type RepositorySource,
} from './ports';

/** The Git applications of an organization, and whether the list stopped at its bound. */
export interface RepositoryConnectionList {
  readonly items: readonly (ConnectedApplication & { readonly connected: boolean })[];
  readonly truncated: boolean;
}

/**
 * Which Git applications the organization's GitHub App still reaches, and connecting one again
 * (ADR 0031, #844). An application names its repository by GitHub's identifier and the installation
 * it is reached through. GitHub gives a new installation when the App is replaced, or removed and
 * installed again: the repository is the same, the installation is not. Until it is connected
 * again, the application keeps running; only what reads its repository is refused.
 */
@Injectable()
export class RepositoryConnections {
  constructor(
    @Inject(APPLICATION_STORE) private readonly store: ApplicationStore,
    @Inject(APPLICATION_TRANSACTION) private readonly transaction: ApplicationTransaction,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  /** For whoever connects the App: it names applications of every environment. */
  list(context: SecurityContext, organizationId: string): Promise<RepositoryConnectionList> {
    return this.scoped(context, 'integration.manage', { organizationId }, async () => {
      const installations = await this.repositories.installations(organizationId);
      const { items, truncated } = await this.store.connections(organizationId, installations);
      return {
        items: items.map((item) => ({
          ...item,
          connected: installations.includes(item.installationId),
        })),
        truncated,
      };
    });
  }

  /**
   * Points an application at the installation that reaches its repository now. Only its installation
   * changes: the repository is the same one by GitHub's identifier, and its branch, path and
   * configuration stay as they are. Nothing is deployed: the next push does, or a deployment asked
   * for. The caller needs what creating the application from that repository needs.
   */
  async reconnect(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    now = new Date(),
  ): Promise<Application> {
    const { organizationId } = target;
    const read = async () => {
      const application = await this.store.find(target, applicationId);
      if (!application) throw new NotFoundError('application');
      const { repository } = application;
      if (!repository)
        throw new ConflictError(
          'application_not_from_repository',
          'This application’s configuration does not come from a repository.',
        );
      const installations = await this.repositories.installations(organizationId);
      return {
        application: { ...application, repository },
        connected: installations.includes(repository.installationId),
        installations,
      };
    };
    const before = await this.scoped(context, 'deploy.run', target, read);
    if (before.connected) return before.application;
    // GitHub is asked outside any transaction.
    const { repositoryId, installationId: previous } = before.application.repository;
    const located = await this.repositories.locate(organizationId, repositoryId);
    return this.scoped(context, 'deploy.run', target, async () => {
      if (!(await this.store.lock(before.application))) throw new NotFoundError('application');
      const current = await read();
      // Another request connected it meanwhile.
      if (current.connected) return current.application;
      // The installation GitHub answered for went meanwhile, or the application changed.
      if (
        !current.installations.includes(located.installationId) ||
        current.application.repository.repositoryId !== repositoryId
      )
        throw new ConflictError(
          'github_connection_changed',
          'The GitHub App changed meanwhile. Try again.',
        );
      const application = await this.store.connect(current.application, located, now);
      await this.events.publish([
        createEvent({
          type: 'application.repository_connected',
          organizationId,
          actor: resourceActor(context),
          target: { type: 'application', id: application.id },
          payload: {
            projectId: application.projectId,
            environmentId: application.environmentId,
            name: application.name,
            repository: located.fullName,
            repositoryId,
            installationId: located.installationId,
            previousInstallationId: previous,
          },
          occurredAt: now,
        }),
      ]);
      return application;
    });
  }

  private scoped<T>(
    context: SecurityContext,
    permission: Exclude<Permission, 'profile.read'>,
    scope: { organizationId: string } | ApplicationTarget,
    work: () => Promise<T>,
  ): Promise<T> {
    const target = {
      organizationId: scope.organizationId,
      ...('environmentId' in scope
        ? { projectId: scope.projectId, environmentId: scope.environmentId }
        : {}),
    };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, target);
        return this.transaction.runTenant(target.organizationId, work);
      },
      { permission, target },
    );
  }
}
