import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { parseShipkeepConfig } from '@shipkeep/config-schema';
import {
  type Actor,
  ConflictError,
  createEvent,
  InvalidInputError,
  NotFoundError,
  type Permission,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { CONTROL_PLANE_HOST } from '../../../platform/config/control-plane-host';
import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { DOMAIN_RESOLVER, type DomainResolver } from '../../../platform/net/domain-resolver';
import { isPublicAddress } from '../../../platform/net/public-address';
import { WebReach } from '../../fleet/application/web-reach';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  addressesToAsk,
  type Application,
  applicationConfig,
  type ApplicationHost,
  type ApplicationRepository,
  type ApplicationTarget,
  assertBackupTarget,
  assertConfigEditable,
  assertDomainsAvailable,
  assertSameName,
  backsUpVolumes,
  type DomainDns,
  domainDns,
  domainReach,
  type DomainReach,
} from '../domain/application';
import { CERTIFICATE_STALE_MS, type DomainCertificate } from '../domain/certificates';
import { domainsReleased } from '../domain/domain-events';

import {
  APPLICATION_STORE,
  APPLICATION_TRANSACTION,
  type ApplicationStore,
  type ApplicationTransaction,
  DOMAIN_CERTIFICATE_STORE,
  type DomainCertificateStore,
  type FollowerPage,
  type RepositoryConfig,
  type RepositoryFollower,
  REPOSITORY_SOURCE,
  type RepositoryLocation,
  type RepositorySource,
} from './ports';

/** What the domain list shows: where the name points, and the certificate nodes serve for it. */
export interface DomainStatus extends DomainDns {
  /** Given by `auto_domain` on a server that runs it, and not listed in the configuration. */
  readonly automatic: boolean;
  /** False for a test address, served in plain HTTP. */
  readonly https: boolean;
  /** The recent reading that expires first, undefined while no node reported one. */
  readonly certificate: DomainCertificate | undefined;
}

/**
 * Applications of an environment (SPEC 4, PLAN M3.4b). Defining or changing one needs `deploy.run`
 * (developers only on unprotected environments, SPEC 7), because a configuration change takes
 * effect at the next deployment; reading needs `environment.read`.
 */
@Injectable()
export class ApplicationCommands {
  constructor(
    @Inject(APPLICATION_STORE) private readonly store: ApplicationStore,
    @Inject(APPLICATION_TRANSACTION) private readonly transaction: ApplicationTransaction,
    @Inject(DOMAIN_RESOLVER) private readonly resolver: DomainResolver,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
    @Inject(CONTROL_PLANE_HOST) private readonly controlPlaneHost: string,
    @Inject(DOMAIN_CERTIFICATE_STORE) private readonly certificates: DomainCertificateStore,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly web: WebReach,
  ) {}

  /**
   * Creates an application whose configuration is the shipkeep.yml of a GitHub repository, read
   * at the branch's head (ADR 0031). GitHub is asked between two checks of the caller's access,
   * outside any transaction. Deploying stays a separate request.
   */
  async createFromRepository(
    context: SecurityContext,
    target: ApplicationTarget,
    location: RepositoryLocation,
    now = new Date(),
  ): Promise<Application> {
    await this.scoped(context, 'deploy.run', target, () => Promise.resolve());
    const read = await this.repositories.read(target.organizationId, location);
    const parsed = parseShipkeepConfig(read.text);
    if (!parsed.ok)
      throw new InvalidInputError(
        'invalid_application_config',
        `The configuration at ${location.configPath} is invalid.`,
        { issues: parsed.issues.slice(0, 20), commit: read.commitSha },
      );
    return this.createGit(
      context,
      target,
      parsed.config,
      { ...location, fullName: read.fullName, commitSha: read.commitSha },
      now,
    );
  }

  /**
   * Creates an application that follows a branch, from a configuration read there or, with
   * `repository.pending`, about to be written there (ADR 0039). Joins the caller's transaction.
   */
  async createGit(
    context: SecurityContext,
    target: ApplicationTarget,
    document: unknown,
    repository: ApplicationRepository,
    now = new Date(),
  ): Promise<Application> {
    const config = applicationConfig(document, 'git');
    assertDomainsAvailable(config.config, [this.controlPlaneHost]);
    return this.scoped(context, 'deploy.run', target, async () => {
      const created = await this.store.create(
        target,
        config,
        sha256(config.canonical),
        context.userId,
        now,
        repository,
      );
      if (!created)
        throw new ConflictError(
          'application_name_taken',
          'An application with this name already exists in the environment.',
        );
      await this.accept(resourceActor(context), created, now);
      await this.audit(
        'created',
        resourceActor(context),
        created,
        now,
        undefined,
        // No commit holds a configuration still to be written: the one that does is audited then.
        repository.pending ? undefined : repository.commitSha,
      );
      return created;
    });
  }

  /**
   * The Git applications a push to `branch` of a repository deploys. Runs in the caller's tenant
   * transaction; checks no permission: a verified delivery of the organization's own App is the
   * system acting.
   */
  followers(
    organizationId: string,
    push: { installationId: number; repositoryId: number; branch: string },
    page?: FollowerPage,
  ): Promise<Application[]> {
    return this.store.followers(organizationId, push, page);
  }

  /**
   * Makes a configuration read from the repository the application's, with the commit it was read
   * at and the repository's current name, in the caller's tenant transaction (ADR 0031): as the
   * system for a push, or as `actor`, whose permission the caller checked. The same configuration at the same commit changes nothing. The name stays the
   * application's, and a domain another application claims is refused, as for any configuration.
   * Answers the application locked, with whether its environment is protected now; `moved` when
   * another push changed it since `listed` was read, before GitHub was asked.
   */
  async applyRepositoryConfig(
    organizationId: string,
    listed: Application,
    read: RepositoryConfig,
    now = new Date(),
    actor: Actor = SYSTEM_ACTOR,
  ): Promise<RepositoryFollower | 'moved'> {
    if (listed.source !== 'git' || !(await this.store.lock(listed)))
      throw new NotFoundError('application');
    // Read again once locked: GitHub was asked meanwhile, and an administrator may have changed
    // the environment's protection in that time.
    const follower = await this.store.follower(organizationId, listed.id);
    const current = follower?.application;
    if (!follower || !current?.repository) throw new NotFoundError('application');
    // Another push applied since this one listed the application: GitHub may have answered it
    // after this one, so this read is not applied over it. The push is tried again, with the
    // application as stored now.
    if (
      current.updatedAt.getTime() !== listed.updatedAt.getTime() ||
      current.configSha !== listed.configSha ||
      current.repository.commitSha !== listed.repository?.commitSha
    )
      return 'moved';
    const parsed = parseShipkeepConfig(read.text);
    if (!parsed.ok)
      throw new InvalidInputError(
        'invalid_application_config',
        `The configuration at ${current.repository.configPath} is invalid.`,
        { issues: parsed.issues.slice(0, 20), commit: read.commitSha },
      );
    const config = applicationConfig(parsed.config, 'git');
    assertDomainsAvailable(config.config, [this.controlPlaneHost]);
    assertSameName(current, config);
    const configSha = sha256(config.canonical);
    const changed = configSha !== current.configSha;
    // The same configuration at another commit, or under the repository's new name, is recorded
    // too: a release made from it names that commit. So is the branch's first file (ADR 0039).
    if (
      !changed &&
      !current.repository.pending &&
      current.repository.commitSha === read.commitSha &&
      current.repository.fullName === read.fullName
    )
      return follower;
    const updated = await this.store.replaceConfig(
      current,
      current.configSha,
      config,
      configSha,
      now,
      { fullName: read.fullName, commitSha: read.commitSha },
    );
    if (!updated)
      throw new ConflictError(
        'application_config_changed',
        'The configuration changed meanwhile; reload it and retry.',
      );
    if (changed) await this.accept(actor, updated, now);
    await this.audit('updated', actor, updated, now, current.configSha, read.commitSha);
    return { application: updated, protectedEnvironment: follower.protectedEnvironment };
  }

  create(
    context: SecurityContext,
    target: ApplicationTarget,
    document: unknown,
    now = new Date(),
  ): Promise<Application> {
    const config = applicationConfig(document);
    assertDomainsAvailable(config.config, [this.controlPlaneHost]);
    return this.scoped(context, 'deploy.run', target, async () => {
      const created = await this.store.create(
        target,
        config,
        sha256(config.canonical),
        context.userId,
        now,
      );
      if (!created)
        throw new ConflictError(
          'application_name_taken',
          'An application with this name already exists in the environment.',
        );
      await this.accept(resourceActor(context), created, now);
      await this.audit('created', resourceActor(context), created, now);
      return created;
    });
  }

  /** `expectedSha` is the hash the caller edited, so a concurrent change is never overwritten. */
  updateConfig(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    expectedSha: string,
    document: unknown,
    now = new Date(),
  ): Promise<Application> {
    const config = applicationConfig(document);
    assertDomainsAvailable(config.config, [this.controlPlaneHost]);
    return this.scoped(context, 'deploy.run', target, async () => {
      const found = await this.store.find(target, applicationId);
      // The application's row lock orders this change with a deployment, which takes it before it
      // reads the configuration: a release never snapshots domains this change frees (#302).
      if (!found || !(await this.store.lock(found))) throw new NotFoundError('application');
      const current = await this.store.find(target, applicationId);
      if (!current) throw new NotFoundError('application');
      assertConfigEditable(current);
      assertSameName(current, config);
      const changed = () =>
        new ConflictError(
          'application_config_changed',
          'The configuration changed meanwhile; reload it and retry.',
        );
      if (expectedSha !== current.configSha) throw changed();
      const configSha = sha256(config.canonical);
      // Saving the same configuration changes nothing and records nothing.
      if (configSha === current.configSha) return current;
      const updated = await this.store.replaceConfig(current, expectedSha, config, configSha, now);
      if (!updated) throw changed();
      await this.accept(resourceActor(context), updated, now);
      await this.audit('updated', resourceActor(context), updated, now, current.configSha);
      return updated;
    });
  }

  get(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
  ): Promise<Application> {
    return this.scoped(context, 'environment.read', target, async () => {
      const found = await this.store.find(target, applicationId);
      if (!found) throw new NotFoundError('application');
      return found;
    });
  }

  list(context: SecurityContext, target: ApplicationTarget): Promise<Application[]> {
    return this.scoped(context, 'environment.read', target, () => this.store.list(target));
  }

  /**
   * Where the application's domains and its automatic addresses (ADR 0039) point, and whether they
   * reach a node running it (PLAN M3.6b1). The application and its hosts are read in one tenant transaction; the lookups run
   * outside it.
   */
  async domains(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    now = new Date(),
  ): Promise<DomainStatus[]> {
    return (await this.resolved(context, target, applicationId, now)).domains;
  }

  /**
   * Whether these addresses answer from the internet (#973). Each is asked where it points, among
   * the declared addresses of the servers running the application, and nowhere else: the caller
   * chooses no address, and learns none that the DNS does not already give.
   */
  async reach(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    now = new Date(),
  ): Promise<DomainReach[]> {
    const { domains, hosts } = await this.resolved(context, target, applicationId, now);
    return Promise.all(
      domains.map(async (domain) =>
        domainReach(domain, await this.web.of(addressesToAsk(domain.addresses, hosts, now))),
      ),
    );
  }

  private async resolved(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    now: Date,
  ): Promise<{ domains: DomainStatus[]; hosts: ApplicationHost[] }> {
    const { application, automatic, hosts, readings } = await this.scoped(
      context,
      'environment.read',
      target,
      async () => {
        const found = await this.store.find(target, applicationId);
        if (!found) throw new NotFoundError('application');
        return {
          application: found,
          automatic: await this.store.automaticAddresses(found),
          hosts: await this.store.hosts(found),
          readings: await this.certificates.forApplication(
            found.organizationId,
            found.id,
            new Date(now.getTime() - CERTIFICATE_STALE_MS),
          ),
        };
      },
    );
    // One that the configuration has listed since is a domain like another.
    const listed = (application.config.domains ?? []).map((hostname) => ({
      hostname,
      automatic: false,
      https: true,
    }));
    const names = new Set(listed.map(({ hostname }) => hostname));
    const given = automatic.filter(({ hostname }) => !names.has(hostname));
    const domains = await Promise.all(
      [...listed, ...given.map((address) => ({ ...address, automatic: true }))].map(
        async ({ hostname, ...served }) => ({
          ...domainDns(
            hostname,
            await this.resolver.addresses(hostname),
            isPublicAddress,
            hosts,
            now,
          ),
          ...served,
          certificate: readings.get(hostname),
        }),
      ),
    );
    return { domains, hosts };
  }

  /**
   * What a configuration that is saved needs of its organization: hostnames of its own, since each
   * belongs to one application (SPEC 4), and somewhere to send the backups it asks for.
   */
  private async accept(actor: Actor, application: Application, now: Date): Promise<void> {
    if (backsUpVolumes(application.config))
      assertBackupTarget(
        application.config,
        await this.store.hasBackupTarget(application.organizationId),
      );
    const { taken, released } = await this.store.syncDomains(
      application,
      application.config.domains ?? [],
      now,
    );
    if (taken)
      throw new ConflictError('domain_taken', 'Another application already uses this domain.', {
        hostname: taken,
      });
    if (released.length)
      await this.events.publish(domainsReleased(application, released, actor, now));
  }

  private scoped<T>(
    context: SecurityContext,
    permission: Exclude<Permission, 'profile.read'>,
    target: ApplicationTarget,
    work: () => Promise<T>,
  ): Promise<T> {
    const scope = {
      organizationId: target.organizationId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, scope);
        return this.transaction.runTenant(target.organizationId, work);
      },
      { permission, target: scope },
    );
  }

  private audit(
    action: 'created' | 'updated',
    actor: Actor,
    application: Application,
    now: Date,
    previousSha?: string,
    commitSha?: string,
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type: `application.${action}`,
        organizationId: application.organizationId,
        actor,
        target: { type: 'application', id: application.id },
        // Hashes only: the configuration may carry non-secret values the audit log does not need.
        payload: {
          projectId: application.projectId,
          environmentId: application.environmentId,
          name: application.name,
          source: application.source,
          ...(application.repository
            ? {
                repository: application.repository.fullName,
                repositoryId: application.repository.repositoryId,
                branch: application.repository.branch,
                configPath: application.repository.configPath,
              }
            : {}),
          ...(commitSha ? { commitSha } : {}),
          configSha: application.configSha,
          ...(previousSha ? { previousConfigSha: previousSha } : {}),
        },
        occurredAt: now,
      }),
    ]);
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
