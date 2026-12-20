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
  restore: 'The backup was not restored',
} as const;
export type DatabaseStep = keyof typeof STEPS;

/**
 * Creating, starting and restarting are the same: the container is made again, whatever is left of
 * the last one, on the volume that holds the data. It stops first, in its own time, since two
 * engines on one volume would corrupt it, and only once its image and its network are ready.
 */
export const RUN: readonly DatabaseStep[] = (Object.keys(STEPS) as DatabaseStep[]).filter(
  (step) => step !== 'restore',
);
/** A new database that is to hold a backup takes it last, once its login can write there. */
const RESTORE: readonly DatabaseStep[] = [...RUN, 'restore'];
/** From the first step that stops something: what brings back what an update or a resize replaced. */
export const REPLACE = RUN.slice(RUN.indexOf('stop'));
/** The keys of those steps, which run with the image and the limits the database had before. */
const BACK = 'back:';

/** How long an engine that starts, or recovers from a crash, has to accept connections. */
const READY_MS = 10 * 60_000;
/** Between two tries: an engine that crashes at once is refused as fast as it is asked. */
const AGAIN_MS = 15_000;
/** How long a server that went away may still come back before its restore is given up. */
const SERVER_PATIENCE_MS = 60 * 60_000;

/**
 * The restores after which the volume may hold part of the backup, or all of it, where a restore is a
 * single transaction (SPEC 3.3): one whose end is not known, and one that found something there. Any
 * other was undone. Should that prove wrong, the next try finds the volume not empty, and this says so.
 */
const SOILING: ReadonlySet<ActionReason | null> = new Set([
  null,
  'copy_interrupted',
  'copy_running',
  'database_not_empty',
  'action_failed',
  'deadline_exceeded',
]);

export interface DatabaseContext {
  readonly state: DatabaseState;
  /** A restore that fails leaves nothing. Where it is no single transaction, any may leave a part. */
  readonly restoresWhole: boolean;
  /** When its operation was asked. */
  readonly startedAt: Date;
  /** When its server was last heard of. */
  readonly serverSeenAt?: Date | null;
  /** Its address, on its environment's routed network only. */
  readonly routed?: Allocation['routed'];
  /**
   * Why its server cannot run this engine, as a sentence. `sure` when that is known of the very
   * image it runs: nothing is asked then. Otherwise it is said once the engine did not answer.
   */
  readonly unfit?: { readonly why: string; readonly sure: boolean } | undefined;
  /** What the steps of this operation answered, by key. */
  readonly steps: ReadonlyMap<string, StepOutcome>;
}

export type DatabaseDecision =
  /** No operation is under way. */
  | { readonly kind: 'done' }
  /** Its server works, or has not applied the private network set it needs. */
  | { readonly kind: 'wait' }
  | {
      readonly kind: 'ask';
      readonly step: DatabaseStep;
      readonly key: string;
      /** As it was before its update, or its resize. */
      readonly previous?: true;
    }
  /** The operation ended: well, or with what went wrong. */
  | {
      readonly kind: 'settle';
      readonly failure: string | null;
      /** Why an update or a resize did not hold: the database runs as it did before. */
      readonly undone?: string;
      /** Its volume may hold part of a backup: no other try starts on it. */
      readonly soiled?: true;
    };

const IN_FLIGHT: ReadonlySet<StepOutcome['state']> = new Set([
  'queued',
  'pending',
  'running',
  'compensating',
]);
/** Its server may still do it. */
export function underway({ state }: StepOutcome): boolean {
  return IN_FLIGHT.has(state);
}

/**
 * The next thing a database's operation needs, as a pure function of what was observed: it resumes
 * after any restart. A step that fails ends the operation and undoes nothing: the next start or stop
 * begins again from whatever is on the server. An update and a resize alone are undone (ADR 0038,
 * section 2): the previous image, which every minor of a major can follow on one volume, or the
 * previous limits run again.
 */
export function planDatabase(context: DatabaseContext, now: Date): DatabaseDecision {
  const { state } = context;
  if (!isUnderway(state)) return { kind: 'done' };
  const replaced = REPLACED[state];
  if (state !== 'stopping' && context.unfit?.sure && context.steps.size === 0) {
    const { why } = context.unfit;
    // Nothing of it was done: the database is as it was.
    return replaced
      ? { kind: 'settle', failure: null, undone: why }
      : { kind: 'settle', failure: why };
  }
  if (state === 'restoring') return planRestore(context, now);
  const forward = walk(context, state === 'stopping' ? ['stop'] : RUN, '', now);
  if (forward.kind !== 'ended') return forward;
  const { step, failure } = forward;
  if (!replaced || step === null || failure === null) return { kind: 'settle', failure };
  if (!REPLACE.includes(step)) return { kind: 'settle', failure: null, undone: failure };
  const back = walk(context, REPLACE, BACK, now);
  if (back.kind === 'ask') return { ...back, previous: true };
  if (back.kind === 'wait') return back;
  return back.failure === null
    ? {
        kind: 'settle',
        failure: null,
        undone: failure === NOT_READY ? replaced.notReady : failure,
      }
    : {
        kind: 'settle',
        failure: `${failure} ${replaced.neither}: ${back.failure}`,
      };
}

/** A restore that fails undoes nothing either: whatever is left on the server serves nobody. */
export function planRestore(
  context: Omit<DatabaseContext, 'state'>,
  now: Date,
): Exclude<DatabaseDecision, { readonly kind: 'done' }> {
  const walked = walk(context, RESTORE, '', now);
  if (walked.kind === 'ask') return walked;
  const { outcome } = latest(context.steps, 'restore');
  if (walked.kind === 'wait') {
    const seen = Math.max(context.serverSeenAt?.getTime() ?? 0, context.startedAt.getTime());
    return outcome && now.getTime() - seen >= SERVER_PATIENCE_MS
      ? { kind: 'settle', failure: SERVER_LOST, soiled: true }
      : { kind: 'wait' };
  }
  const { step, failure } = walked;
  const soiled =
    step === 'restore' && (!context.restoresWhole || SOILING.has(outcome?.reason ?? null));
  return { kind: 'settle', failure, ...(soiled ? { soiled } : {}) };
}

export type Walked =
  | { readonly kind: 'wait' }
  | { readonly kind: 'ask'; readonly step: DatabaseStep; readonly key: string }
  /** Every step succeeded, or this one failed. */
  | { readonly kind: 'ended'; readonly step: DatabaseStep | null; readonly failure: string | null };

/** Goes through the steps in order, each under `prefix`, up to the first that is not done. */
export function walk(
  {
    routed,
    steps,
    startedAt,
    unfit,
  }: Pick<DatabaseContext, 'routed' | 'steps' | 'startedAt' | 'unfit'>,
  order: readonly DatabaseStep[],
  prefix: string,
  now: Date,
): Walked {
  for (const step of order) {
    const { key, outcome } = latest(steps, `${prefix}${step}`);
    if (!outcome) {
      // The agent makes no routed network that its set does not name (ADR 0034).
      if (step === 'network' && routed && !routed.named)
        return routed.waitedOut
          ? { kind: 'ended', step, failure: NETWORK_NOT_NAMED }
          : { kind: 'wait' };
      return { kind: 'ask', step, key };
    }
    if (underway(outcome)) return { kind: 'wait' };
    if (outcome.state === 'succeeded') continue;
    const copied = step === 'configure' && outcome.reason === 'copy_running';
    if (outcome.reason === 'database_not_ready' || copied) {
      const since = (from: Date) => now.getTime() - from.getTime();
      if (since(steps.get(`${prefix}start`)?.endedAt ?? startedAt) >= READY_MS)
        return {
          kind: 'ended',
          step,
          failure: copied
            ? failureOf(step, outcome)
            : unfit
              ? `${DID_NOT_ANSWER} ${unfit.why}`
              : NOT_READY,
        };
      if (outcome.endedAt && since(outcome.endedAt) < AGAIN_MS) return { kind: 'wait' };
      return { kind: 'ask', step, key: `${prefix}${step}:r${String(round(key) + 1)}` };
    }
    return { kind: 'ended', step, failure: failureOf(step, outcome) };
  }
  return { kind: 'ended', step: null, failure: null };
}

/** A step's last round, asked or not: `step`, then `step:r2`, `step:r3`… */
function latest(steps: DatabaseContext['steps'], step: string) {
  let key = step;
  for (let next = 2; steps.has(`${step}:r${String(next)}`); next++)
    key = `${step}:r${String(next)}`;
  return { key, outcome: steps.get(key) };
}
const round = (key: string): number => Number(/:r([0-9]+)$/.exec(key)?.[1] ?? 1);

const SERVER_LOST =
  'The server stopped answering while it restored the backup. Try again once it is back: the restore begins again, in another volume.';
const DID_NOT_ANSWER = 'The database did not accept connections within 10 minutes.';
/**
 * The operations that are undone. `notReady` is said once the database runs again, so there is
 * nothing to start; `neither`, when it does not run as it was either.
 */
const REPLACED: Partial<
  Record<DatabaseState, { readonly notReady: string; readonly neither: string }>
> = {
  updating: {
    notReady: 'The newer version did not accept connections within 10 minutes.',
    neither: 'The previous version did not come back either',
  },
  resizing: {
    notReady: 'With its new limits, the database did not accept connections within 10 minutes.',
    neither: 'The database did not come back with its previous limits either',
  },
};
export const NOT_READY =
  'The database did not accept connections within 10 minutes. It may still be recovering from a crash, or its data directory may be damaged: check its logs, then start it again.';

/** In place of the agent's own text, for the causes a person can act on. */
const CAUSES: Partial<Record<ActionReason, string>> = {
  ...PULL_FAILURES,
  volume_missing:
    'The server no longer has the volume of this database: its disk was replaced, or the volume was removed there. Nothing was started, since the database would start empty. Restore the disk of that server, then start it again.',
  out_of_memory:
    'The database ran out of memory while the backup was restored, and nothing of it was kept. This says nothing of the backup: restore it into a database with more memory.',
  container_name_taken:
    'The container was not created: another container already has its name on the server.',
};

function failureOf(step: DatabaseStep, { state, reason }: StepOutcome): string {
  if (state === 'expired')
    return `${STEPS[step]}: the server did not answer in time. Check that it is connected, then try again.`;
  const known = reason ? CAUSES[reason] : undefined;
  if (known) return known;
  const text = reason ? reasonText(reason) : null;
  return `${STEPS[step]}${text ? `: ${text}` : ''}.`;
}
