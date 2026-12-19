import type { StepOutcome } from '../../deployments/domain/pipeline';

import {
  type DatabaseContext,
  type DatabaseStep,
  NOT_READY,
  planRestore,
  REPLACE,
  RUN,
  walk,
} from './database-plan';

/**
 * A restore in place (ADR 0038, section 7) has two parts. Beside the database, which nothing touches,
 * a container of its own fills a new volume with the backup (`planBeside`). Then that volume takes
 * over: the database stops, and starts on it (`planSwitch`).
 */

/** What ends the container beside: the data it wrote is whole on its volume, and nobody's. */
const CLOSE = ['stop', 'remove'] as const satisfies readonly DatabaseStep[];
const CLOSING = 'close:';

export type BesideDecision =
  | { readonly kind: 'wait' }
  | { readonly kind: 'ask'; readonly step: DatabaseStep; readonly key: string }
  /** The new volume holds all of the backup, and no engine runs on it. */
  | { readonly kind: 'switch' }
  /** Nothing of the database changed. */
  | { readonly kind: 'fail'; readonly failure: string; readonly soiled?: true };

export function planBeside(context: Omit<DatabaseContext, 'state'>, now: Date): BesideDecision {
  const filled = planRestore(context, now);
  if (filled.kind !== 'settle') return filled;
  const { failure, soiled } = filled;
  if (failure !== null)
    return { kind: 'fail', failure: ofTheRestored(failure), ...(soiled ? { soiled } : {}) };
  const closed = walk(context, CLOSE, CLOSING, now);
  if (closed.kind !== 'ended') return closed;
  return closed.failure === null ? { kind: 'switch' } : { kind: 'fail', failure: closed.failure };
}

/** It is the restored one that did not answer: nobody is to start the database that runs. */
function ofTheRestored(failure: string): string {
  return failure === NOT_READY
    ? 'The restored database did not accept connections within 10 minutes.'
    : failure;
}

/** The database as it was before the switch. */
export interface Replaced {
  /** It ran: it runs again when the new volume does not. */
  readonly ran: boolean;
  /** Its server is the one of the new volume. */
  readonly sameServer: boolean;
  /** Its server answers, is away, or was removed from Shipkeep, which then asks it nothing. */
  readonly server: 'answers' | 'away' | 'removed';
}
export interface SwitchContext extends Omit<
  DatabaseContext,
  'state' | 'restoresWhole' | 'serverSeenAt'
> {
  readonly replaced: Replaced;
  /** The server of the new volume was removed from Shipkeep. */
  readonly removed: boolean;
}

export type SwitchDecision =
  | { readonly kind: 'wait' }
  | {
      readonly kind: 'ask';
      readonly step: DatabaseStep;
      readonly key: string;
      /** On the server, the container and the volume it had before. */
      readonly previous?: true;
    }
  | { readonly kind: 'done' }
  /** The database is as it was before the restore, and runs if it did. */
  | { readonly kind: 'undone'; readonly failure: string }
  /** Neither runs. It stays on the new volume when the previous one is out of reach. */
  | { readonly kind: 'failed'; readonly failure: string; readonly stays: boolean };

/** The keys of the steps on what the database had before: it stops, then comes back. */
const OLD = 'old:';
const BACK = 'back:';
/** The new container stops before the previous one comes back, on one server. */
const UNDO = 'undo:';

/**
 * The next thing the switch needs. The previous container stops first, so that nothing writes to
 * data that is being replaced. Whatever then fails, the previous container is made again on the
 * previous volume, which was not touched, as after an update that does not hold.
 */
export function planSwitch(context: SwitchContext, now: Date): SwitchDecision {
  const { ran, sameServer, server } = context.replaced;
  const previous = (walked: { readonly step: DatabaseStep; readonly key: string }) =>
    ({ kind: 'ask', ...walked, previous: true }) as const;
  const stopped = walk(context, ['stop'], OLD, now);
  // A server that is lost holds nothing back: what it still runs stops once it is back. One that
  // stopped the container before it went away is waited for, should the new one not run.
  const lost =
    !sameServer &&
    (server === 'removed' ||
      (server === 'away' && !(stopped.kind === 'ended' && stopped.failure === null)));
  let failure: string | null = null;
  if (!lost) {
    if (stopped.kind === 'ask') return previous(stopped);
    if (stopped.kind === 'wait') return stopped;
    failure = stopped.failure;
  }
  if (failure === null) {
    const forward = context.removed
      ? ({ kind: 'ended', failure: SERVER_REMOVED } as const)
      : walk(context, RUN, '', now);
    if (forward.kind !== 'ended') return forward;
    if (forward.failure === null) return { kind: 'done' };
    failure = ofTheRestored(forward.failure);
    if (lost) return { kind: 'failed', failure, stays: true };
    if (sameServer) {
      const undone = walk(context, ['stop'], UNDO, now);
      if (undone.kind !== 'ended') return undone;
      if (undone.failure !== null) return neither(failure, undone.failure);
    }
  }
  if (!ran) return { kind: 'undone', failure };
  const back = walk(context, REPLACE, BACK, now);
  if (back.kind === 'ask') return previous(back);
  if (back.kind === 'wait') return back;
  return back.failure === null ? { kind: 'undone', failure } : neither(failure, back.failure);
}

const SERVER_REMOVED = 'The server of the restored data was removed from Shipkeep.';

function neither(failure: string, back: string): SwitchDecision {
  return {
    kind: 'failed',
    failure: `${failure} The database as it was did not come back either: ${back}`,
    stays: false,
  };
}

/** A container that nothing uses any more: that of a restore that ended, or that it replaced. */
export type EvictionDecision =
  | { readonly kind: 'wait' }
  | { readonly kind: 'ask'; readonly step: (typeof CLOSE)[number]; readonly key: string }
  | { readonly kind: 'gone' }
  /** Its server is away, or refused it: asked again once it is back, or later. */
  | { readonly kind: 'later' };

/** Between two tries on a server that answers. */
const AGAIN_MS = 5 * 60_000;

export function planEviction(
  steps: ReadonlyMap<string, StepOutcome>,
  reachable: boolean,
  now: Date,
): EvictionDecision {
  for (const step of CLOSE) {
    let round = 1;
    while (steps.has(`${step}:r${String(round + 1)}`)) round++;
    const outcome = steps.get(round === 1 ? step : `${step}:r${String(round)}`);
    if (outcome?.state === 'succeeded') continue;
    if (outcome && !ENDED.has(outcome.state)) return { kind: 'wait' };
    if (!reachable) return { kind: 'later' };
    if (!outcome) return { kind: 'ask', step, key: step };
    if (outcome.endedAt && now.getTime() - outcome.endedAt.getTime() < AGAIN_MS)
      return { kind: 'later' };
    return { kind: 'ask', step, key: `${step}:r${String(round + 1)}` };
  }
  return { kind: 'gone' };
}
const ENDED: ReadonlySet<StepOutcome['state']> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'compensated',
  'expired',
]);
