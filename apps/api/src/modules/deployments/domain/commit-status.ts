import { type DeploymentState, isTenantId } from '@shipkeep/domain';

import type { DeploymentTrigger } from './release';

// The state of a deployment on its commit (ADR 0031, #845), as GitHub's commit statuses show it. A
// public repository shows them to everyone: they name the application and where it runs, and never
// say why a deployment failed.

/** GitHub's states of a commit status. */
export const COMMIT_STATUS_STATES = ['pending', 'success', 'failure', 'error'] as const;
export type CommitStatusState = (typeof COMMIT_STATUS_STATES)[number];

/** What GitHub shows on a commit. */
export interface CommitStatus {
  readonly commitSha: string;
  readonly state: CommitStatusState;
  /** The status's name: GitHub keeps the last one sent for each, on each commit. */
  readonly context: string;
  readonly description: string;
  /** The deployment's page, for whoever may open it. */
  readonly url: string;
}

/** Every other state is one of a deployment under way. */
const ENDED: Readonly<Partial<Record<DeploymentState, CommitStatusState>>> = {
  succeeded: 'success',
  // A later rollback took its place: the commit was deployed all the same.
  rolled_back: 'success',
  failed: 'failure',
  // Neither a success nor the commit's fault: what GitHub calls an error.
  cancelled: 'error',
};

export function commitStatusState(state: DeploymentState): CommitStatusState {
  return ENDED[state] ?? 'pending';
}

/**
 * Whether a deployment is one of its commit: a push, a person or a rollback deploys that commit.
 * A stop, a maintenance change, a new password or a restore runs what serves again, and says
 * nothing of the commit.
 */
export function deploysItsCommit(deployment: {
  readonly trigger: DeploymentTrigger;
  readonly plan: { readonly stop?: boolean; readonly maintenance?: boolean };
}): boolean {
  return (
    ['manual', 'webhook', 'rollback'].includes(deployment.trigger) &&
    !deployment.plan.stop &&
    !deployment.plan.maintenance
  );
}

/** Where an application runs, by the names its organization gave. */
export interface StatusNames {
  readonly project: string;
  readonly environment: string;
  readonly application: string;
}

/**
 * One name per application and environment: an application's name is unique in its environment, an
 * environment's in its project, a project's slug in its organization.
 */
export function commitStatusContext(names: StatusNames): string {
  return `shipkeep/${names.project}/${names.environment}/${names.application}`;
}

/** GitHub refuses a longer description. */
const MAX_DESCRIPTION = 140;

export function commitStatusDescription(state: CommitStatusState, names: StatusNames): string {
  const { application, environment } = names;
  const text = {
    pending: `Deploying ${application} to ${environment}`,
    success: `Deployed ${application} to ${environment}`,
    failure: `Could not deploy ${application} to ${environment}`,
    error: `The deployment of ${application} to ${environment} was cancelled`,
  }[state];
  return text.slice(0, MAX_DESCRIPTION);
}

/**
 * What an operation shows: the deployment whose change asked for it, its commit, and what is
 * needed to show it even once the application is deleted. The state is the one seen then: an
 * attempt reads the current one first.
 */
export interface CommitStatusIntent {
  readonly projectId: string;
  readonly environmentId: string;
  readonly applicationId: string;
  readonly deploymentId: string;
  readonly commitSha: string;
  readonly context: string;
  readonly state: CommitStatusState;
  readonly names: StatusNames;
  readonly installationId: number;
  readonly repositoryId: number;
}

/**
 * What came of it: shown, with the state and the deployment GitHub shows now, or not shown, with
 * why GitHub or the App does not take it.
 */
export type CommitStatusResult =
  | { readonly shown: true; readonly state: CommitStatusState; readonly deploymentId: string }
  | { readonly shown: false; readonly code: string };

const COMMIT = /^[0-9a-f]{40}$/;
const CONTEXT = /^shipkeep\/[^/]+\/[^/]+\/[^/]+$/;
const CODE = /^[a-z_]{1,64}$/;

const stateOf = (value: unknown) => COMMIT_STATUS_STATES.find((state) => state === value);
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const name = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= 80;

/** A stored intent, or undefined when it is not one this control plane writes. */
export function commitStatusIntent(value: unknown): CommitStatusIntent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const { projectId, environmentId, applicationId, deploymentId, commitSha, context } = raw;
  const { installationId, repositoryId } = raw;
  const state = stateOf(raw['state']);
  const names = (raw['names'] ?? {}) as Record<string, unknown>;
  const { project, environment, application } = names;
  if (
    !isTenantId(projectId) ||
    !isTenantId(environmentId) ||
    !isTenantId(applicationId) ||
    !isTenantId(deploymentId) ||
    typeof commitSha !== 'string' ||
    !COMMIT.test(commitSha) ||
    typeof context !== 'string' ||
    context.length > 160 ||
    !CONTEXT.test(context) ||
    !state ||
    !name(project) ||
    !name(environment) ||
    !name(application) ||
    !positive(installationId) ||
    !positive(repositoryId)
  )
    return undefined;
  return {
    projectId,
    environmentId,
    applicationId,
    deploymentId,
    commitSha,
    context,
    state,
    names: { project, environment, application },
    installationId,
    repositoryId,
  };
}

/** A stored result, or undefined when it is not one this control plane writes. */
export function commitStatusResult(value: unknown): CommitStatusResult | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { shown, state: given, deploymentId, code } = value as Record<string, unknown>;
  if (shown === false)
    return typeof code === 'string' && CODE.test(code) ? { shown, code } : undefined;
  const state = stateOf(given);
  return shown === true && state && isTenantId(deploymentId)
    ? { shown, state, deploymentId }
    : undefined;
}
