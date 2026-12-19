import { ConflictError, InvalidInputError } from './errors.js';

/** SPEC 5.1 deployment states, in pipeline order, then the terminal outcomes. */
export const DEPLOYMENT_STATES = [
  'queued',
  'building',
  'built',
  'stopping',
  'releasing',
  'scheduling',
  'starting',
  'health_checking',
  'switching',
  'draining',
  'succeeded',
  'failed',
  'cancelled',
  'rolled_back',
] as const;
export type DeploymentState = (typeof DEPLOYMENT_STATES)[number];

const PIPELINE: readonly DeploymentState[] = [
  'queued',
  'building',
  'built',
  'stopping',
  'releasing',
  'scheduling',
  'starting',
  'health_checking',
  'switching',
  'draining',
  'succeeded',
];
/**
 * Where a deployment that stops the previous release first (`plan.recreate`) may have stopped it
 * without serving the new one yet: ending there, it starts the previous one again (ADR 0038).
 */
const PREVIOUS_MAY_BE_STOPPED: ReadonlySet<DeploymentState> = new Set([
  'stopping',
  'releasing',
  'scheduling',
  'starting',
  'health_checking',
  'switching',
]);
const FINISHED: ReadonlySet<DeploymentState> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'rolled_back',
]);
const MAX_ERROR = 512;

/** What the pipeline must do for this deployment; fixed when it is queued. */
export interface DeploymentPlan {
  /** False for image sources: `building` and `built` are skipped. */
  readonly build: boolean;
  /** False when no release command is defined: `releasing` is skipped (SPEC 5.1). */
  readonly release: boolean;
  /**
   * True for a stop (SPEC 5.1): nothing is built, released, placed or started. The deployment
   * goes from `queued` to `draining`, where the serving replicas are removed.
   */
  readonly stop?: boolean;
  /**
   * Entering or leaving maintenance (ADR 0025): nothing is built, released, placed or started.
   * The deployment goes from `queued` to `switching`, where the routes serve the maintenance page
   * or the replicas again.
   */
  readonly maintenance?: MaintenanceChange;
  /**
   * True when the previous release stops before the new one starts (`deploy.strategy: recreate`,
   * ADR 0038), in `stopping`. Otherwise the new one starts beside it and `stopping` is skipped.
   */
  readonly recreate?: boolean;
}

export const MAINTENANCE_CHANGES = ['enter', 'leave'] as const;
export type MaintenanceChange = (typeof MAINTENANCE_CHANGES)[number];

export interface Deployment {
  readonly id: string;
  readonly state: DeploymentState;
  readonly plan: DeploymentPlan;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
  readonly error: string | null;
  /**
   * True while a failed or cancelled `recreate` deployment puts the previous release back. It
   * holds its application until then: no other deployment may start beside either release.
   */
  readonly restoring?: boolean;
}

/** How a stopped deployment leaves traffic (SPEC 5.1). */
export type RoutingOutcome = 'untouched' | 'restore_previous' | 'new_release_serving';

export function isFinished(state: DeploymentState): boolean {
  return FINISHED.has(state);
}

/** At most one unfinished deployment per application (SPEC 4). */
export function isActive(state: DeploymentState): boolean {
  return !FINISHED.has(state);
}

/** The state after `state` for this plan, skipping stages the plan does not need. */
export function nextState(state: DeploymentState, plan: DeploymentPlan): DeploymentState {
  const index = PIPELINE.indexOf(state);
  if (index < 0 || state === 'succeeded') throw invalidTransition(state, 'advance');
  for (const candidate of PIPELINE.slice(index + 1)) {
    if (plan.stop && candidate !== 'draining' && candidate !== 'succeeded') continue;
    if (plan.maintenance && candidate !== 'switching' && candidate !== 'succeeded') continue;
    if (!plan.build && (candidate === 'building' || candidate === 'built')) continue;
    if (!plan.recreate && candidate === 'stopping') continue;
    if (!plan.release && candidate === 'releasing') continue;
    return candidate;
  }
  throw invalidTransition(state, 'advance');
}

export function advance(deployment: Deployment, now: Date): Deployment {
  const state = nextState(deployment.state, deployment.plan);
  return { ...deployment, state, finishedAt: state === 'succeeded' ? now : null };
}

/**
 * Stops an unfinished deployment as failed or cancelled. Routing is untouched before
 * `switching`, restored to the previous upstreams during it, and already serving the new release
 * once draining began. With `recreate`, the previous release may be stopped from `stopping` on:
 * until the switch is over, the deployment then keeps `restoring` it.
 */
export function stop(
  deployment: Deployment,
  outcome: 'failed' | 'cancelled',
  error: string | null,
  now: Date,
): { deployment: Deployment; routing: RoutingOutcome } {
  if (isFinished(deployment.state)) throw invalidTransition(deployment.state, outcome);
  const restoring =
    deployment.plan.recreate === true && PREVIOUS_MAY_BE_STOPPED.has(deployment.state);
  const routing: RoutingOutcome =
    restoring || deployment.state === 'switching'
      ? 'restore_previous'
      : deployment.state === 'draining'
        ? 'new_release_serving'
        : 'untouched';
  return {
    deployment: {
      ...deployment,
      state: outcome,
      finishedAt: now,
      error: boundedError(error),
      ...(restoring ? { restoring } : {}),
    },
    routing,
  };
}

/**
 * Ends the restoration of a `recreate` deployment: the application takes deployments again.
 * `problem` says what did not come back, after the reason the deployment ended.
 */
export function restored(deployment: Deployment, problem: string | null): Deployment {
  if (!deployment.restoring) throw invalidTransition(deployment.state, 'finish restoring');
  if (problem === null) return { ...deployment, restoring: false };
  const room = MAX_ERROR - problem.length - 1;
  const why = deployment.error ?? '';
  const cut = why.length > room ? `${why.slice(0, room - 1)}…` : why;
  return { ...deployment, restoring: false, error: boundedError(`${cut} ${problem}`) };
}

/** Marks a succeeded deployment as superseded by a rollback to an earlier release. */
export function rollBack(deployment: Deployment): Deployment {
  if (deployment.state !== 'succeeded') throw invalidTransition(deployment.state, 'roll back');
  return { ...deployment, state: 'rolled_back' };
}

/** Every transition SPEC 5.1 allows, for documentation and exhaustive tests. */
export function allowedTransitions(state: DeploymentState): readonly DeploymentState[] {
  if (state === 'succeeded') return ['rolled_back'];
  if (isFinished(state)) return [];
  const forward = PIPELINE.slice(PIPELINE.indexOf(state) + 1);
  return [...forward, 'failed', 'cancelled'];
}

function boundedError(error: string | null): string | null {
  if (error === null) return null;
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
  const clean = error.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!clean) throw new InvalidInputError('invalid_deployment_error', 'A failure needs a reason.');
  return clean.slice(0, MAX_ERROR);
}

function invalidTransition(state: DeploymentState, action: string): ConflictError {
  return new ConflictError(
    'invalid_deployment_transition',
    `A ${state} deployment cannot ${action}.`,
    {
      state,
    },
  );
}
