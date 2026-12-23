import { Inject, Injectable } from '@nestjs/common';
import { parseShipkeepConfig } from '@shipkeep/config-schema';
import { ConflictError, InvalidInputError, type Secret } from '@shipkeep/domain';

import { ApplicationCommands } from '../../apps/application/application-commands';
import {
  type GitWriteMode,
  REPOSITORY_SOURCE,
  type RepositoryLocation,
  type RepositorySource,
} from '../../apps/application/ports';
import { RepositoryReadings } from '../../apps/application/repository-readings';
import {
  applicationConfig,
  type ApplicationRepository,
  type ApplicationTarget,
} from '../../apps/domain/application';
import { configFileExists } from '../../apps/domain/config-file';
import { candidateAt } from '../../apps/domain/repository-survey';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { DurableReplay } from '../../identity/application/durable-replay';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import {
  ExternalOperations,
  type OperationInput,
} from '../../operations/application/external-operations';
import { ResourceCommands } from '../../organizations/application/resource-commands';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { SecretCommands } from '../../secrets/application/secret-commands';

import { DeploymentCommands } from './deployment-commands';
import { DEPLOYMENT_TRANSACTION, type DeploymentTransaction } from './ports';
import { type Launched, RepositoryLaunchOperation } from './repository-launch-operation';

/** An application to create from a repository and to deploy, in one request (ADR 0039). */
export interface RepositoryLaunch {
  readonly installationId: number;
  readonly repositoryId: number;
  /** The repository's default branch when none is given. */
  readonly branch?: string;
  /** From the root of the repository, empty for the root. */
  readonly directory: string;
  /** Its shipkeep.yml, to write; absent when the directory has one, which is used as it is. */
  readonly config?: object;
  /** The values the environment does not have yet, among those the configuration names. */
  readonly secrets: readonly { readonly name: string; readonly value: Secret }[];
  /** Existing ones, or what to create. A new project has only new environments. */
  readonly place:
    | { readonly projectId: string; readonly environmentId: string }
    | {
        readonly projectId: string;
        readonly environment: NewEnvironment;
      }
    | {
        readonly project: {
          readonly name: string;
          readonly slug: string;
          readonly gitWriteMode?: GitWriteMode;
        };
        readonly environment: NewEnvironment;
      };
}

interface NewEnvironment {
  readonly name: string;
  /** Unprotected: a push deploys without waiting for an administrator (SPEC 7). */
  readonly deployEachPush: boolean;
}

/** What the repository holds where the application is, at its branch's head. */
interface Seen {
  readonly location: RepositoryLocation;
  readonly fullName: string;
  readonly commitSha: string;
}

/**
 * One-click deployment (ADR 0039, section 2). One transaction checks everything and creates what is
 * missing: the project, the environment, the application and the values of its secrets. The file is
 * then written to the repository as a durable operation, whose end deploys the commit that holds
 * it. A directory that has a shipkeep.yml needs no writing: its application is deployed at once.
 *
 * GitHub is asked outside any transaction, and the caller's access is checked before and after.
 */
@Injectable()
export class RepositoryLaunches {
  constructor(
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly readings: RepositoryReadings,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly resources: ResourceCommands,
    private readonly secrets: SecretCommands,
    private readonly creation: ApplicationCommands,
    private readonly deployments: DeploymentCommands,
    private readonly operations: ExternalOperations,
    private readonly operation: RepositoryLaunchOperation,
  ) {}

  async launch(
    context: SecurityContext,
    organizationId: string,
    request: RepositoryLaunch,
    replay?: DurableReplay,
    now = new Date(),
  ): Promise<Launched> {
    const names = request.secrets.map(({ name }) => name);
    if (new Set(names).size !== names.length)
      throw new InvalidInputError('secret_given_twice', 'A secret is given twice.');
    await this.assertMay(context, organizationId, request.place);
    // A retry finds what the first request recorded, and GitHub is not asked again: its application
    // exists even if its file was refused. Without a file to write nothing is recorded: the name,
    // taken by then, is what refuses a second application.
    const earlier = await this.earlier(context, organizationId, replay);
    if (earlier) return earlier;
    this.readings.admit(organizationId, now.getTime());
    return request.config
      ? this.write(context, organizationId, request, request.config, replay, now)
      : this.use(context, organizationId, request, now);
  }

  /** What an earlier request with this key recorded, brought to its end. */
  private async earlier(
    context: SecurityContext,
    organizationId: string,
    replay: DurableReplay | undefined,
  ): Promise<Launched | undefined> {
    if (!replay) return undefined;
    const id = await this.operations.keyed(organizationId, replay, true);
    if (!id) return undefined;
    replay.replayed = true;
    return this.operation.finish(context, organizationId, id);
  }

  /** Creates the application, records the file to write, then writes it. */
  private async write(
    context: SecurityContext,
    organizationId: string,
    request: RepositoryLaunch,
    document: object,
    replay: DurableReplay | undefined,
    now: Date,
  ): Promise<Launched> {
    const { config } = applicationConfig(document, 'git');
    let seen: Seen;
    try {
      seen = await this.see(organizationId, request, false);
    } catch (error: unknown) {
      // The file in the way may be the one that a request with this very key wrote meanwhile.
      const earlier = await this.earlier(context, organizationId, replay);
      if (earlier) return earlier;
      throw error;
    }
    const { location, fullName, commitSha } = seen;
    const prepare = async (): Promise<OperationInput> => {
      const target = await this.place(context, organizationId, request, now);
      const repository: ApplicationRepository = {
        ...location,
        fullName,
        commitSha,
        pending: { state: 'writing', refusal: null, pullRequest: null },
      };
      const application = await this.creation.createGit(context, target, config, repository, now);
      // What would refuse its deployment refuses it now, before anything is written.
      await this.deployments.deployable(application, now);
      return this.operation.input(context, application, repository);
    };
    const recorded = await this.accounts.run(context, () =>
      this.transaction.runTenant(organizationId, async () =>
        replay
          ? this.operations.once(organizationId, replay, prepare, now, true)
          : { id: await this.operations.begin(await prepare(), now), earlier: false },
      ),
    );
    if (recorded.earlier && replay) replay.replayed = true;
    return this.operation.finish(context, organizationId, recorded.id);
  }

  /** Creates the application from the shipkeep.yml its directory has, and deploys it. */
  private async use(
    context: SecurityContext,
    organizationId: string,
    request: RepositoryLaunch,
    now: Date,
  ): Promise<Launched> {
    const { location } = await this.see(organizationId, request, true);
    const read = await this.repositories.read(organizationId, location);
    const parsed = parseShipkeepConfig(read.text);
    if (!parsed.ok)
      throw new InvalidInputError(
        'invalid_application_config',
        `The configuration at ${location.configPath} is invalid.`,
        { issues: parsed.issues.slice(0, 20), commit: read.commitSha },
      );
    return this.accounts.run(context, () =>
      this.transaction.runTenant(organizationId, async () => {
        const target = await this.place(context, organizationId, request, now);
        const application = await this.creation.createGit(
          context,
          target,
          parsed.config,
          { ...location, fullName: read.fullName, commitSha: read.commitSha },
          now,
        );
        const draft = await this.deployments.deployable(application, now);
        const { deployment } = await this.deployments.queueRelease(
          context,
          application,
          draft,
          now,
        );
        return { application, deploymentId: deployment.id };
      }),
    );
  }

  /** The directory at the head of the branch, which must hold a shipkeep.yml, or none. */
  private async see(
    organizationId: string,
    { installationId, repositoryId, branch, directory }: RepositoryLaunch,
    configured: boolean,
  ): Promise<Seen> {
    return this.repositories.look(
      organizationId,
      { installationId, repositoryId, ...(branch === undefined ? {} : { branch }) },
      (look) => {
        const candidate = candidateAt([...look.files], directory);
        if (!candidate && directory !== '')
          throw new InvalidInputError(
            'repository_directory_unknown',
            'No application was found in this directory of the repository.',
          );
        const present = candidate?.configured ?? false;
        if (present && !configured) throw configFileExists();
        if (!present && configured)
          throw new ConflictError(
            'repository_config_missing',
            'This directory of the repository has no shipkeep.yml yet: review the one Shipkeep proposes.',
          );
        return Promise.resolve({
          location: {
            installationId,
            repositoryId,
            branch: look.branch,
            configPath: directory === '' ? 'shipkeep.yml' : `${directory}/shipkeep.yml`,
          },
          fullName: look.fullName,
          commitSha: look.commitSha,
        });
      },
    );
  }

  /** In the caller's transaction: the environment, created if asked, with the secrets given. */
  private async place(
    context: SecurityContext,
    organizationId: string,
    { place, secrets }: RepositoryLaunch,
    now: Date,
  ): Promise<ApplicationTarget> {
    const projectId =
      'projectId' in place
        ? place.projectId
        : (await this.resources.createProject(context, organizationId, place.project, now)).id;
    const environmentId =
      'environmentId' in place
        ? place.environmentId
        : (
            await this.resources.createEnvironment(
              context,
              { organizationId, projectId },
              { name: place.environment.name, protected: !place.environment.deployEachPush },
              now,
            )
          ).id;
    const target = { organizationId, projectId, environmentId };
    // Its other applications may use them: a value is replaced where it is seen, never from here.
    // In one order, so that two requests that add the same names do not wait for each other.
    const taken: string[] = [];
    for (const { name, value } of [...secrets].sort((a, b) => (a.name < b.name ? -1 : 1)))
      if (!(await this.secrets.add(context, target, name, value, now))) taken.push(name);
    if (taken.length)
      throw new ConflictError(
        'secret_already_set',
        'The environment has a secret of this name already. Leave it out to use it, or change its value on the page of the environment.',
        { names: taken },
      );
    return target;
  }

  /** Before GitHub is asked: what the place needs. Creating each part checks its own again. */
  private async assertMay(
    context: SecurityContext,
    organizationId: string,
    place: RepositoryLaunch['place'],
  ): Promise<void> {
    await this.accounts.run(context, () =>
      'environmentId' in place
        ? this.access.require(context.userId, 'deploy.run', { organizationId, ...place })
        : 'projectId' in place
          ? this.access.require(context.userId, 'environment.create', {
              organizationId,
              projectId: place.projectId,
            })
          : this.access.require(context.userId, 'project.create', { organizationId }),
    );
  }
}
