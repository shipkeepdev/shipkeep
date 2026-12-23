import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { isDomainError, NotFoundError } from '@shipkeep/domain';

import { ConfigChangeOperation } from '../../apps/application/config-change-operation';
import { APPLICATION_STORE, type ApplicationStore } from '../../apps/application/ports';
import { configChangeId, location } from '../../apps/application/repository-configs';
import type { Application, ApplicationRepository } from '../../apps/domain/application';
import {
  type ConfigChangeIntent,
  type ConfigChangeResult,
  configCreationIntent,
} from '../../apps/domain/config-change';
import { newConfigFile } from '../../apps/domain/config-file';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import {
  ExternalOperations,
  type OperationInput,
} from '../../operations/application/external-operations';
import {
  type OperationHandler,
  OperationInProgress,
  type OperationOutcome,
} from '../../operations/application/ports';
import type { ExternalOperation } from '../../operations/domain/external-operation';
import { TenantAccess } from '../../organizations/application/tenant-access';
import type { ReleaseDraft } from '../domain/release';

import { DeploymentCommands } from './deployment-commands';
import {
  DEPLOYMENT_STORE,
  DEPLOYMENT_TRANSACTION,
  type DeploymentStore,
  type DeploymentTransaction,
} from './ports';

type Operation = ExternalOperation<ConfigChangeIntent, ConfigChangeResult>;
export type GitApplication = Application & { readonly repository: ApplicationRepository };

export interface Launched {
  readonly application: Application;
  /** Null while its file is being written, once it was refused, or when nothing could be queued. */
  readonly deploymentId: string | null;
}

/**
 * The first shipkeep.yml of an application deployed in one click (ADR 0039, section 2), as a durable
 * external operation (ADR 0036): written to its repository and audited like a change of the file,
 * then, in the transaction that completes it, the commit that holds it is recorded and deployed.
 * Once, whoever completes it: the request that asked for it, or recovery.
 */
@Injectable()
export class RepositoryLaunchOperation implements OnModuleInit {
  private readonly logger = new Logger(RepositoryLaunchOperation.name);

  constructor(
    private readonly operations: ExternalOperations,
    private readonly changes: ConfigChangeOperation,
    @Inject(APPLICATION_STORE) private readonly applications: ApplicationStore,
    @Inject(DEPLOYMENT_STORE) private readonly store: DeploymentStore,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    private readonly deployments: DeploymentCommands,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  onModuleInit(): void {
    this.operations.register('repository_config_creation', this.handler());
  }

  /** The kind's handler; the request that records the operation passes its own context. */
  handler(request?: SecurityContext): OperationHandler<ConfigChangeIntent, ConfigChangeResult> {
    return {
      ...this.changes.handler(request),
      intent: configCreationIntent,
      ended: (operation, outcome, now) => this.ended(operation, outcome, now),
    };
  }

  /** What writes the application's file in `repository`, which has none at its commit. */
  async input(
    { userId, securityVersion, ip }: SecurityContext,
    application: Application,
    repository: ApplicationRepository,
  ): Promise<OperationInput> {
    const { organizationId, projectId, environmentId, config } = application;
    const where = location(repository);
    const intent: ConfigChangeIntent = {
      applicationId: application.id,
      projectId,
      environmentId,
      name: application.name,
      // Who asked, never how they proved it: no credential is recorded.
      actor: { userId, securityVersion, ip },
      location: where,
      fullName: repository.fullName,
      base: repository.commitSha,
      // The same file in the same place has the same name: asked for again, it is found again.
      changeId: configChangeId(where, null, { ...config }),
      blobSha: null,
      text: newConfigFile(config),
      mode: await this.applications.writeMode({ organizationId, projectId, environmentId }),
    };
    return {
      organizationId,
      kind: 'repository_config_creation',
      applicationId: application.id,
      intent,
    };
  }

  /**
   * Writes the file if no attempt has, and answers the application as it is then. A refusal is not
   * the request's failure: the application exists, and says why its file was not written. Anything
   * else leaves the file to recovery.
   */
  async finish(context: SecurityContext, organizationId: string, id: string): Promise<Launched> {
    try {
      await this.operations.run(organizationId, id, undefined, this.handler(context));
    } catch (error: unknown) {
      // The error stays out of the log: it may carry the store's or GitHub's details.
      if (!isDomainError(error) && !(error instanceof OperationInProgress))
        this.logger.warn(
          { organizationId, operationId: id },
          "an application's first configuration is left to recovery",
        );
    }
    const { intent } = await this.operations.find(organizationId, id);
    const { applicationId, projectId, environmentId } = intent as ConfigChangeIntent;
    const target = { organizationId, projectId, environmentId };
    return this.accounts.run(context, async () => {
      await this.accounts.assertSessionLive(context);
      await this.access.require(context.userId, 'deploy.run', target);
      return this.transaction.runTenant(organizationId, async () => {
        const application = await this.applications.find(target, applicationId);
        if (!application) throw new NotFoundError('application');
        return this.launched(application);
      });
    });
  }

  async launched(application: Application): Promise<Launched> {
    const latest = (await this.store.list(application.id)).at(0);
    return { application, deploymentId: latest?.id ?? null };
  }

  private async ended(
    operation: Operation,
    outcome: OperationOutcome<ConfigChangeResult>,
    now: Date,
  ): Promise<void> {
    const application = await this.locked(operation);
    // Deleted meanwhile: the file is audited, and nothing is left to deploy.
    if (!application) return;
    const { pending } = application.repository;
    if (outcome.state !== 'completed') {
      // Without `pending`, somebody pushed the file meanwhile, and the application follows it.
      if (pending)
        await this.applications.placeConfigFile(
          application,
          {
            state: 'refused',
            refusal:
              outcome.state === 'abandoned' ? outcome.refusal.code : 'config_write_unverified',
            pullRequest: pending.pullRequest,
          },
          now,
        );
      return;
    }
    const { result } = outcome;
    const written = pending
      ? await this.applications.placeConfigFile(
          application,
          result.via === 'commit'
            ? null
            : { state: 'proposed', refusal: null, pullRequest: result.number },
          now,
          result.commitSha,
        )
      : application;
    // A commit on the branch comes back as a push, which may be handled before this: it has
    // recorded the commit then, and deployed it unless the environment is protected.
    if (written.repository.commitSha !== result.commitSha) return;
    const latest = await this.store.latestRelease(written.id);
    if (latest?.commitSha === result.commitSha && latest.configSha === written.configSha) return;
    await this.deploy(operation, written, now);
  }

  /**
   * Deploys the commit as who asked, if they still may. What refuses it was checked before the file
   * was written, and holds no operation back: the application waits, and its page says why when
   * somebody deploys it.
   */
  private async deploy(
    { intent }: Operation,
    application: GitApplication,
    now: Date,
  ): Promise<void> {
    const { userId, securityVersion, ip } = intent.actor;
    let draft: ReleaseDraft;
    try {
      await this.access.require(userId, 'deploy.run', {
        organizationId: application.organizationId,
        projectId: application.projectId,
        environmentId: application.environmentId,
      });
      draft = await this.deployments.deployable(application, now);
    } catch (error: unknown) {
      if (!isDomainError(error)) throw error;
      this.logger.warn(
        { applicationId: application.id, code: error.code },
        'an application whose file was written is not deployed',
      );
      return;
    }
    await this.deployments.queueRelease(
      { userId, securityVersion, ip, userAgent: '' },
      application,
      draft,
      now,
    );
  }

  /** The operation's application, locked and read again, while it still follows a repository. */
  private async locked({
    organizationId,
    intent: { applicationId },
  }: Operation): Promise<GitApplication | undefined> {
    if (!(await this.applications.lock({ id: applicationId, organizationId }))) return undefined;
    const found = await this.applications.findById(organizationId, applicationId);
    return found?.repository ? { ...found, repository: found.repository } : undefined;
  }
}
