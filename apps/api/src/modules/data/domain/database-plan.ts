import type { ActionReason } from '../../fleet/domain/agent-action';
import { reasonText } from '../../fleet/domain/agent-action';
import {
  type Allocation,
  NETWORK_NOT_NAMED,
  PULL_FAILURES,
  type StepOutcome,
} from '../../deployments/domain/pipeline';

import { type DatabaseState, isUnderway } from './database';

/** What a database asks of its server, in this order, and what it says when one is refused. */
const STEPS = {
  network: "The environment's network was not made on the server",
  pull: "The server did not pull the engine's image",
  volume: "The database's volume was not made on the server",
  stop: 'The container was not stopped',
  remove: 'The previous container was not removed',
  create: 'The container was not created',
  start: 'The container was not started',
  configure: "The database's login was not set",
} as const;
export type DatabaseStep = keyof typeof STEPS;

/**
 * Creating, starting and restarting are the same: the container is made again, whatever is left of
 * the last one, on the volume that holds the data. It stops first, in its own time, since two
 * engines on one volume would corrupt it, and only once its image and its network are ready.
 */
const RUN = Object.keys(STEPS) as DatabaseStep[];

/** How long an engine that starts, or recovers from a crash, has to accept connections. */
const READY_MS = 10 * 60_000;

export interface DatabaseContext {
  readonly state: DatabaseState;
  /** When its operation was asked. */
  readonly startedAt: Date;
  /** Its address, on its environment's routed network only. */
  readonly routed?: Allocation['routed'];
  /** What the steps of this operation answered, by key. */
  readonly steps: ReadonlyMap<string, StepOutcome>;
}

export type DatabaseDecision =
  /** No operation is under way. */
  | { readonly kind: 'done' }
  /** Its server works, or has not applied the private network set it needs. */
  | { readonly kind: 'wait' }
  | { readonly kind: 'ask'; readonly step: DatabaseStep; readonly key: string }
  /** The operation ended: well, or with what went wrong. */
  | { readonly kind: 'settle'; readonly failure: string | null };

const IN_FLIGHT: ReadonlySet<StepOutcome['state']> = new Set([
  'queued',
  'pending',
  'running',
  'compensating',
]);

/**
 * The next thing a database's operation needs, as a pure function of what was observed: it resumes
 * after any restart. A step that fails ends the operation and undoes nothing: the next start or stop
 * begins again from whatever is on the server.
 */
export function planDatabase(context: DatabaseContext, now: Date): DatabaseDecision {
  const { state, routed, steps } = context;
  if (!isUnderway(state)) return { kind: 'done' };
  for (const step of state === 'stopping' ? (['stop'] as const) : RUN) {
    const { key, outcome } = latest(steps, step);
    if (!outcome) {
      // The agent makes no routed network that its set does not name (ADR 0034).
      if (step === 'network' && routed && !routed.named)
        return routed.waitedOut ? { kind: 'settle', failure: NETWORK_NOT_NAMED } : { kind: 'wait' };
      return { kind: 'ask', step, key };
    }
    if (IN_FLIGHT.has(outcome.state)) return { kind: 'wait' };
    if (outcome.state === 'succeeded') continue;
    if (outcome.reason === 'database_not_ready') {
      if (now.getTime() - context.startedAt.getTime() < READY_MS)
        return { kind: 'ask', step, key: `${step}:r${String(round(key) + 1)}` };
      return { kind: 'settle', failure: NOT_READY };
    }
    return { kind: 'settle', failure: failure(step, outcome) };
  }
  return { kind: 'settle', failure: null };
}

/** A step's last round, asked or not: `step`, then `step:r2`, `step:r3`… */
function latest(steps: DatabaseContext['steps'], step: DatabaseStep) {
  let key: string = step;
  for (let next = 2; steps.has(`${step}:r${String(next)}`); next++)
    key = `${step}:r${String(next)}`;
  return { key, outcome: steps.get(key) };
}
const round = (key: string): number => Number(/:r([0-9]+)$/.exec(key)?.[1] ?? 1);

const NOT_READY =
  'The database did not accept connections within 10 minutes. It may still be recovering from a crash, or its data directory may be damaged: check its logs, then start it again.';

/** In place of the agent's own text, for the causes a person can act on. */
const CAUSES: Partial<Record<ActionReason, string>> = {
  ...PULL_FAILURES,
  container_name_taken:
    'The container was not created: another container already has its name on the server.',
};

function failure(step: DatabaseStep, { state, reason }: StepOutcome): string {
  if (state === 'expired')
    return `${STEPS[step]}: the server did not answer in time. Check that it is connected, then try again.`;
  const known = reason ? CAUSES[reason] : undefined;
  if (known) return known;
  const text = reason ? reasonText(reason) : null;
  return `${STEPS[step]}${text ? `: ${text}` : ''}.`;
}
