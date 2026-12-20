import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { createEvent, type DomainEvent, isDomainError, SYSTEM_ACTOR } from '@shipkeep/domain';

import { AppConfig } from '../../../platform/config/app-config';
import { REPOSITORY_SOURCE, type RepositorySource } from '../../apps/application/ports';
import { ExternalOperations } from '../../operations/application/external-operations';
import type { ClaimFence, OperationHandler } from '../../operations/application/ports';
import type { ExternalOperation } from '../../operations/domain/external-operation';
import {
  commitStatusContext,
  commitStatusDescription,
  commitStatusIntent,
  type CommitStatusIntent,
  commitStatusResult,
  type CommitStatusResult,
  commitStatusState,
  deploysItsCommit,
} from '../domain/commit-status';

import {
  COMMIT_STATUS_STORE,
  type CommitStatusStore,
  DEPLOYMENT_TRANSACTION,
  type DeploymentTransaction,
} from './ports';

type Operation = ExternalOperation<CommitStatusIntent, CommitStatusResult>;

/** The most times one attempt follows a deployment that changes while its state is sent. */
const MAX_ROUNDS = 5;

/**
 * The state of a deployment on its commit, on GitHub (ADR 0031, #845), as a durable external
 * operation (ADR 0036). It is asked for after the deployment's own transaction, by a job that
 * commits with it, so it never delays a deployment nor fails one.
 *
 * GitHub keeps the last status it receives for each name on each commit, so what counts is that
 * the last one sent is the current state. Each attempt therefore reads the state when it sends it,
 * of the newest deployment of that commit, and reads it again once GitHub has taken it: changed
 * meanwhile, it sends the new one. Of two attempts at once, the one whose status arrives last
 * reads the state after that, so the last status is always the current one, whatever the order.
 */
@Injectable()
export class CommitStatuses
  implements OnModuleInit, OperationHandler<CommitStatusIntent, CommitStatusResult>
{
  /** A status sent twice changes nothing: an attempt that fails lets the next one take over. */
  readonly releaseOnFailure = true;
  private readonly logger = new Logger(CommitStatuses.name);
  private readonly origin: string;

  constructor(
    @Inject(COMMIT_STATUS_STORE) private readonly store: CommitStatusStore,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly operations: ExternalOperations,
    config: AppConfig,
  ) {
    this.origin = new URL(config.get('API_PUBLIC_URL')).origin;
  }

  onModuleInit(): void {
    this.operations.register('commit_status', this);
  }

  /**
   * Shows a deployment's state on its commit, if it deploys one. Throws only when nothing could be
   * recorded; once it is, recovery finishes what this attempt does not.
   */
  async show(organizationId: string, deploymentId: string, now = new Date()): Promise<void> {
    const id = await this.transaction.runTenant(organizationId, async () => {
      const found = await this.store.deployment(organizationId, deploymentId);
      if (!found || !deploysItsCommit(found)) return undefined;
      const { names, commitSha, installationId, repositoryId } = found;
      // The name it was first shown by: a project renamed meanwhile must not leave that one pending.
      const context =
        found.context ??
        (await this.store.name(organizationId, deploymentId, commitStatusContext(names)));
      const intent: CommitStatusIntent = {
        projectId: found.projectId,
        environmentId: found.environmentId,
        applicationId: found.applicationId,
        deploymentId,
        commitSha,
        context,
        state: commitStatusState(found.state),
        names,
        installationId,
        repositoryId,
      };
      return this.operations.begin(
        { organizationId, kind: 'commit_status', applicationId: found.applicationId, intent },
        now,
      );
    });
    if (!id) return;
    try {
      await this.operations.run(organizationId, id);
    } catch {
      // GitHub's answers are never logged. Recovery tries again, for seven days at most.
      this.logger.warn({ deploymentId, operationId: id }, 'commit status left to recovery');
    }
  }

  readonly intent = commitStatusIntent;
  readonly result = commitStatusResult;

  async apply(operation: Operation, fence: ClaimFence): Promise<CommitStatusResult> {
    const { organizationId } = operation;
    let wanted = await this.current(operation);
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (!fence.inTime()) throw new Error('the claim on this operation is about to lapse');
      const { intent } = operation;
      let shown: boolean;
      try {
        shown = await this.repositories.showStatus(organizationId, wanted.location, {
          commitSha: intent.commitSha,
          state: wanted.state,
          context: intent.context,
          description: commitStatusDescription(wanted.state, wanted.names),
          url: this.page(organizationId, intent, wanted.deploymentId),
        });
      } catch (error: unknown) {
        // No App, or an installation gone or suspended: nothing is shown there, and trying again
        // changes nothing. GitHub out of reach is no such refusal: that attempt fails, and another
        // comes.
        if (!isDomainError(error) || error.kind === 'unavailable') throw error;
        return { shown: false, code: error.code };
      }
      // The App may not write statuses there, or GitHub does not have the commit: as above.
      if (!shown) return { shown: false, code: 'github_status_refused' };
      const now = await this.current(operation);
      if (now.state === wanted.state && now.deploymentId === wanted.deploymentId)
        return { shown: true, state: wanted.state, deploymentId: wanted.deploymentId };
      wanted = now;
    }
    throw new Error('the deployment changed at each attempt');
  }

  completed(operation: Operation, result: CommitStatusResult, now: Date): DomainEvent[] {
    return [
      result.shown
        ? this.event('deployment.commit_status_shown', operation, now, {
            state: result.state,
            ...(result.deploymentId === operation.intent.deploymentId
              ? {}
              : { shownDeploymentId: result.deploymentId }),
          })
        : this.event('deployment.commit_status_not_shown', operation, now, { code: result.code }),
    ];
  }

  unverified(operation: Operation, now: Date): DomainEvent[] {
    return [this.event('deployment.commit_status_unverified', operation, now, {})];
  }

  /** The commit's newest deployment now, or what was recorded once the application is gone. */
  private async current(operation: Operation) {
    const { intent, organizationId } = operation;
    const newest = await this.transaction.runTenant(organizationId, () =>
      this.store.newest(organizationId, intent),
    );
    const { installationId, repositoryId } = newest ?? intent;
    return {
      state: newest ? commitStatusState(newest.state) : intent.state,
      deploymentId: newest?.deploymentId ?? intent.deploymentId,
      names: newest?.names ?? intent.names,
      location: { installationId, repositoryId },
    };
  }

  private page(organizationId: string, intent: CommitStatusIntent, deploymentId: string): string {
    return `${this.origin}/orgs/${organizationId}/projects/${intent.projectId}/environments/${intent.environmentId}/applications/${intent.applicationId}/deployments/${deploymentId}`;
  }

  private event(
    type: string,
    operation: Operation,
    now: Date,
    payload: Record<string, string>,
  ): DomainEvent {
    const { intent } = operation;
    return createEvent({
      type,
      organizationId: operation.organizationId,
      actor: SYSTEM_ACTOR,
      target: { type: 'deployment', id: intent.deploymentId },
      payload: {
        projectId: intent.projectId,
        environmentId: intent.environmentId,
        applicationId: intent.applicationId,
        commitSha: intent.commitSha,
        context: intent.context,
        operationId: operation.id,
        ...payload,
      },
      occurredAt: now,
    });
  }
}
