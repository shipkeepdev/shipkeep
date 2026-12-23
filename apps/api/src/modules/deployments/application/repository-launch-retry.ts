import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, isDomainError, NotFoundError } from '@shipkeep/domain';

import { ApplicationCommands } from '../../apps/application/application-commands';
import {
  APPLICATION_STORE,
  type ApplicationStore,
  type ChangePullRequest,
  REPOSITORY_SOURCE,
  type RepositoryConfig,
  type RepositorySource,
} from '../../apps/application/ports';
import { configChangeId, location } from '../../apps/application/repository-configs';
import { RepositoryReadings } from '../../apps/application/repository-readings';
import type { ApplicationTarget, PendingConfigFile } from '../../apps/domain/application';
import { newConfigFile } from '../../apps/domain/config-file';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { DurableReplay } from '../../identity/application/durable-replay';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { ExternalOperations } from '../../operations/application/external-operations';
import { TenantAccess } from '../../organizations/application/tenant-access';

import { DeploymentCommands } from './deployment-commands';
import {
  DEPLOYMENT_STORE,
  DEPLOYMENT_TRANSACTION,
  type DeploymentStore,
  type DeploymentTransaction,
} from './ports';
import {
  type GitApplication,
  type Launched,
  RepositoryLaunchOperation,
} from './repository-launch-operation';

type WaitingApplication = GitApplication & {
  readonly repository: { readonly pending: PendingConfigFile };
};

/** A first shipkeep.yml that the branch does not hold yet, and what became of it. */
export interface PendingConfigFileView {
  readonly state: PendingConfigFile['state'];
  readonly refusal: string | null;
  readonly branch: string;
  readonly configPath: string;
  /** The file, to copy by hand when GitHub does not take it from Shipkeep. */
  readonly text: string;
  /** As GitHub has it now; null when there is none. */
  readonly pullRequest: ChangePullRequest | null;
}

/**
 * An application whose first shipkeep.yml is not on its branch (ADR 0039, section 2): what became of
 * the file, and writing it again after GitHub refused it or somebody closed its pull request.
 */
@Injectable()
export class RepositoryLaunchRetry {
  constructor(
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    @Inject(DEPLOYMENT_STORE) private readonly store: DeploymentStore,
    @Inject(APPLICATION_STORE) private readonly applications: ApplicationStore,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly readings: RepositoryReadings,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly configurations: ApplicationCommands,
    private readonly deployments: DeploymentCommands,
    private readonly operations: ExternalOperations,
    private readonly operation: RepositoryLaunchOperation,
  ) {}

  async view(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
  ): Promise<PendingConfigFileView> {
    const application = await this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'environment.read', target);
        return this.transaction.runTenant(target.organizationId, () =>
          this.waiting(target, applicationId),
        );
      },
      { permission: 'environment.read', target },
    );
    const { repository, config } = application;
    const { pending } = repository;
    const where = location(repository);
    return {
      state: pending.state,
      refusal: pending.refusal,
      branch: repository.branch,
      configPath: repository.configPath,
      text: newConfigFile(config),
      pullRequest:
        pending.pullRequest === null
          ? null
          : ((await this.repositories.changePullRequest(
              target.organizationId,
              where,
              configChangeId(where, null, { ...config }),
            )) ?? null),
    };
  }

  /**
   * Writes the file again: a new pull request once the last one was closed, or the attempt GitHub
   * refused. A file the branch holds by now is used as it is, and its commit deployed: it was
   * pushed by hand, or the push that brought it never reached Shipkeep.
   */
  async again(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    replay?: DurableReplay,
    now = new Date(),
  ): Promise<Launched> {
    const { organizationId } = target;
    const listed = await this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'deploy.run', target);
      return this.transaction.runTenant(organizationId, () => this.git(target, applicationId));
    });
    const earlier = await this.earlier(context, organizationId, replay);
    if (earlier) return earlier;
    assertWaiting(listed);
    this.readings.admit(organizationId, now.getTime());
    const read = await this.onBranch(organizationId, listed);
    if ('text' in read)
      // It may be the file that a request with this very key wrote meanwhile.
      return (
        (await this.earlier(context, organizationId, replay)) ??
        this.adopt(context, target, listed, read, now)
      );
    const recorded = await this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'deploy.run', target);
      return this.transaction.runTenant(organizationId, () => {
        const prepare = async () => {
          if (!(await this.applications.lock(listed))) throw new NotFoundError('application');
          const { repository, ...application } = await this.waiting(target, applicationId);
          if (repository.pending.state === 'writing') throw beingWritten();
          const placed = await this.applications.placeConfigFile(
            { ...application, repository },
            { ...repository.pending, state: 'writing', refusal: null },
            now,
          );
          return this.operation.input(context, placed, {
            ...placed.repository,
            // The commits looked at to find what an attempt wrote start here.
            commitSha: read.commitSha,
          });
        };
        return replay
          ? this.operations.once(organizationId, replay, prepare, now)
          : prepare().then(async (input) => ({
              id: await this.operations.begin(input, now),
              earlier: false,
            }));
      });
    });
    if (recorded.earlier && replay) replay.replayed = true;
    return this.operation.finish(context, organizationId, recorded.id);
  }

  /** What an earlier request with this key recorded, brought to its end. */
  private async earlier(
    context: SecurityContext,
    organizationId: string,
    replay: DurableReplay | undefined,
  ): Promise<Launched | undefined> {
    if (!replay) return undefined;
    const id = await this.operations.keyed(organizationId, replay);
    if (!id) return undefined;
    replay.replayed = true;
    return this.operation.finish(context, organizationId, id);
  }

  /** The file at the branch's head, or that head alone when it has none. */
  private async onBranch(
    organizationId: string,
    { repository }: GitApplication,
  ): Promise<RepositoryConfig | { readonly commitSha: string }> {
    const where = location(repository);
    try {
      return await this.repositories.read(organizationId, where);
    } catch (error: unknown) {
      const commit =
        isDomainError(error) && error.code === 'github_config_not_found'
          ? error.details?.['commit']
          : undefined;
      if (typeof commit !== 'string') throw error;
      return { commitSha: commit };
    }
  }

  private adopt(
    context: SecurityContext,
    target: ApplicationTarget,
    listed: GitApplication,
    read: RepositoryConfig,
    now: Date,
  ): Promise<Launched> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'deploy.run', target);
      return this.transaction.runTenant(target.organizationId, async () => {
        const applied = await this.configurations.applyRepositoryConfig(
          target.organizationId,
          listed,
          read,
          now,
          resourceActor(context),
        );
        if (applied === 'moved')
          throw new ConflictError(
            'application_config_changed',
            'The configuration changed meanwhile; reload it and retry.',
          );
        const { application } = applied;
        // A push may have brought it here already, and deployed it.
        const latest = await this.store.latestRelease(application.id);
        if (latest?.commitSha !== read.commitSha || latest.configSha !== application.configSha)
          await this.deployments.queueRelease(
            context,
            application,
            await this.deployments.deployable(application, now),
            now,
          );
        return this.operation.launched(application);
      });
    });
  }

  private async git(target: ApplicationTarget, applicationId: string): Promise<GitApplication> {
    const application = await this.applications.find(target, applicationId);
    if (!application) throw new NotFoundError('application');
    if (!application.repository) throw noFileExpected();
    return { ...application, repository: application.repository };
  }

  private async waiting(
    target: ApplicationTarget,
    applicationId: string,
  ): Promise<WaitingApplication> {
    const application = await this.git(target, applicationId);
    assertWaiting(application);
    return application;
  }
}

function assertWaiting(application: GitApplication): asserts application is WaitingApplication {
  if (!application.repository.pending) throw noFileExpected();
}

/** Its branch holds shipkeep.yml, or it follows no branch. */
function noFileExpected(): ConflictError {
  return new ConflictError(
    'repository_config_present',
    'This application has no shipkeep.yml waiting to be written.',
  );
}

function beingWritten(): ConflictError {
  return new ConflictError(
    'repository_config_being_written',
    'Its shipkeep.yml is being written to the repository. Try again in a moment.',
  );
}
