import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type Actor,
  createEvent,
  type DomainError,
  type DomainEvent,
  isDomainError,
  NotFoundError,
} from '@shipkeep/domain';

import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import { ExternalOperations } from '../../operations/application/external-operations';
import {
  type ClaimFence,
  OperationAbandoned,
  type OperationHandler,
} from '../../operations/application/ports';
import type { ExternalOperation } from '../../operations/domain/external-operation';
import { TenantAccess } from '../../organizations/application/tenant-access';
import type { ApplicationRepository } from '../domain/application';
import {
  configChangeIntent,
  type ConfigChangeIntent,
  configChangeResult,
  type ConfigChangeResult,
} from '../domain/config-change';
import { configFileChanged } from '../domain/config-file';

import {
  APPLICATION_STORE,
  APPLICATION_TRANSACTION,
  type ApplicationStore,
  type ApplicationTransaction,
  REPOSITORY_SOURCE,
  type RepositoryConfigChange,
  type RepositorySource,
} from './ports';

type Operation = ExternalOperation<ConfigChangeIntent, ConfigChangeResult>;

/**
 * A change of a Git application's shipkeep.yml as a durable external operation (ADR 0036, #600):
 * recorded before GitHub is asked, written outside any transaction and without the account's
 * lock, then audited once, by the request that made it or by recovery, without the user.
 *
 * Each attempt first checks again, in a short transaction, that who asked may still make it: the
 * account (active, same security version), `deploy.run` on the environment, the application still
 * reading its file from the same place, and, for the request's own attempt, its browser session.
 * A first attempt refused there is abandoned, since nothing was sent before it. A later one may
 * follow a write that went through before a crash: it is retried, and ends unverified if that
 * lasts. GitHub refuses the same change twice by itself (the blob a commit names, the branch named
 * after the change), so an attempt that fails lets the next take over at once.
 */
@Injectable()
export class ConfigChangeOperation implements OnModuleInit {
  constructor(
    @Inject(APPLICATION_STORE) private readonly store: ApplicationStore,
    @Inject(APPLICATION_TRANSACTION) private readonly transaction: ApplicationTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly operations: ExternalOperations,
  ) {}

  onModuleInit(): void {
    this.operations.register('repository_config_change', this.handler());
  }

  /**
   * The kind's handler. The request that records a change passes its own context: its attempt also
   * checks that the request's session is still live. Recovery has no session, and keeps none. The
   * creation of the first file is written and audited the same way (ADR 0039).
   */
  handler(request?: SecurityContext): OperationHandler<ConfigChangeIntent, ConfigChangeResult> {
    return {
      releaseOnFailure: true,
      intent: configChangeIntent,
      result: configChangeResult,
      apply: (operation, fence) => this.apply(operation, fence, request),
      completed: (operation, result, now) => [
        event('application.config_written', operation, now, {
          via: result.via,
          commitSha: result.commitSha,
          url: result.url,
          ...(result.via === 'pull_request'
            ? { pullRequest: result.number, pullRequestBranch: result.branch }
            : {}),
        }),
      ],
      // Another operation recorded this very write first: it is audited once, as theirs.
      repeated: (operation, result, earlier, now) => [
        event('application.config_write_repeated', operation, now, {
          via: result.via,
          commitSha: result.commitSha,
          url: result.url,
          ...(result.via === 'pull_request'
            ? { pullRequest: result.number, pullRequestBranch: result.branch }
            : {}),
          earlierOperationId: earlier,
        }),
      ],
      abandoned: (operation, refusal, now) => [
        event('application.config_write_failed', operation, now, {
          code: refusal.code,
          // A branch the refused change left on GitHub, holding nothing of it, is recorded.
          ...leftBranch(refusal),
        }),
      ],
      unverified: (operation, now) => [
        event('application.config_write_unverified', operation, now, {
          mode: operation.intent.mode,
        }),
      ],
    };
  }

  private async apply(
    operation: Operation,
    fence: ClaimFence,
    request?: SecurityContext,
  ): Promise<ConfigChangeResult> {
    const { intent, organizationId } = operation;
    // Nothing was sent outside before a first attempt: a refusal then is known.
    const first = operation.attempts === 1;
    // What this operation wrote: since it began, so that a pull request an earlier request opened
    // and its author closed is not taken for this one's (CodeRabbit on #704).
    const earlier = () =>
      this.repositories.writtenChange(
        organizationId,
        intent.location,
        intent.changeId,
        intent.base,
        operation.createdAt,
      );
    // An earlier attempt may have written it before it could say so. Looking is read only, within
    // the operation's organization and repository: found, it is recorded as who asked then, and
    // nothing is written again, whatever they may do now (CodeRabbit on #704).
    if (!first) {
      const found = await earlier();
      if (found) return found;
    }
    // Writing needs who asked to be allowed to now.
    try {
      await this.authorize(organizationId, intent, request);
    } catch (error: unknown) {
      if (first && refused(error)) throw new OperationAbandoned(error);
      throw error;
    }
    try {
      return await this.repositories.writeConfig(
        organizationId,
        intent.location,
        {
          changeId: intent.changeId,
          blobSha: intent.blobSha,
          text: intent.text,
          // No person in the commit or the pull request: the repository may be public. The audit
          // log keeps who asked for it.
          ...message(intent),
          mode: intent.mode,
        },
        fence,
      );
    } catch (error: unknown) {
      if (!refused(error)) throw error;
      // Refused: another attempt, or another request for the same change, may have written it.
      let found: ConfigChangeResult | undefined;
      try {
        found = await earlier();
      } catch (lookup: unknown) {
        // Nobody wrote it before a first attempt, whose own write was refused.
        if (first) throw new OperationAbandoned(error);
        throw lookup;
      }
      if (found) return found;
      throw new OperationAbandoned(error);
    }
  }

  /**
   * In one short transaction, under the account's lock: who asked may still make the change, on
   * the same file of the same application. Nothing stays locked while GitHub is asked.
   */
  private async authorize(
    organizationId: string,
    intent: ConfigChangeIntent,
    request?: SecurityContext,
  ): Promise<void> {
    const { actor } = intent;
    const context: SecurityContext = {
      userId: actor.userId,
      securityVersion: actor.securityVersion,
      ip: actor.ip,
      userAgent: '',
      ...(request?.session ? { session: request.session } : {}),
    };
    const scope = {
      organizationId,
      projectId: intent.projectId,
      environmentId: intent.environmentId,
    };
    await this.accounts.run(
      context,
      async () => {
        await this.accounts.assertSessionLive(context);
        await this.access.require(actor.userId, 'deploy.run', scope);
        const application = await this.transaction.runTenant(organizationId, () =>
          this.store.find(scope, intent.applicationId),
        );
        if (!application?.repository) throw new NotFoundError('application');
        if (!sameFile(application.repository, intent.location)) throw configFileChanged();
      },
      { permission: 'deploy.run', target: scope },
    );
  }
}

/** The commit's first line, which is the pull request's title, and the rest of its message. */
function message({
  name,
  blobSha,
  location: { branch, configPath },
}: ConfigChangeIntent): Pick<RepositoryConfigChange, 'title' | 'body'> {
  return blobSha === null
    ? {
        title: `Deploy ${name} with Shipkeep`,
        body: `Made in Shipkeep: ${configPath} says how ${name} is built and run. Once it is on ${branch}, each push to ${branch} deploys, unless the environment is protected.`,
      }
    : {
        title: `Change the configuration of ${name}`,
        body: `Made in Shipkeep, in ${configPath}. Once on ${branch}, it deploys like any other push, unless the environment is protected.`,
      };
}

/** Where an application reads its file: the change is written there, or nowhere. */
export function sameFile(
  repository: ApplicationRepository,
  location: ConfigChangeIntent['location'],
): boolean {
  return (
    repository.installationId === location.installationId &&
    repository.repositoryId === location.repositoryId &&
    repository.branch === location.branch &&
    repository.configPath === location.configPath
  );
}

/** The change's branch a refusal names as left on GitHub, when it is one this code makes. */
function leftBranch(refusal: DomainError): Record<string, string> {
  const branch = refusal.details?.['branch'];
  const head = refusal.details?.['branchHead'];
  return typeof branch === 'string' &&
    /^shipkeep\/config-[0-9a-f]{16}$/.test(branch) &&
    typeof head === 'string' &&
    /^[0-9a-f]{40}$/.test(head)
    ? { leftBranch: branch, leftBranchHead: head }
    : {};
}

/** A refusal is known: an answer that never came, or GitHub unavailable, never is one. */
function refused(error: unknown): error is DomainError {
  return isDomainError(error) && error.kind !== 'unavailable';
}

/** Audited as who asked, from the intent: recovery has nobody else to name. */
function event(
  type: string,
  operation: Operation,
  now: Date,
  payload: Record<string, string | number>,
): DomainEvent {
  const { intent } = operation;
  const actor: Actor = { kind: 'user', id: intent.actor.userId, ip: intent.actor.ip };
  return createEvent({
    type,
    organizationId: operation.organizationId,
    actor,
    target: { type: 'application', id: intent.applicationId },
    payload: {
      projectId: intent.projectId,
      environmentId: intent.environmentId,
      name: intent.name,
      repository: intent.fullName,
      branch: intent.location.branch,
      configPath: intent.location.configPath,
      fromCommit: intent.base,
      operationId: operation.id,
      ...payload,
    },
    occurredAt: now,
  });
}
