import { ConflictError } from '@shipkeep/domain';

import type { StepOutcome } from '../../deployments/domain/pipeline';
import { reasonText } from '../../fleet/domain/agent-action';

import { copyRunning } from './database';

/** What its server does to delete a database, in this order, and what it says when it did not. */
export const DELETION_STEPS = {
  stop: 'Its container was not stopped',
  remove: 'Its container was not removed',
  erase: 'Its volume was not deleted',
} as const;
export type DeletionStep = keyof typeof DELETION_STEPS;

/**
 * Refuses the deletion of a database that an application uses or a backup reads, or that its server
 * cannot do now (ADR 0038, section 8). On a server that was removed (`server` undefined) nothing
 * is asked: only the records go.
 */
export function assertDeletable(context: {
  readonly applications: readonly { readonly id: string; readonly name: string }[];
  readonly copying: boolean;
  readonly server: { readonly name: string; readonly ready: boolean } | undefined;
}): void {
  const { applications, copying, server } = context;
  if (applications.length)
    throw new ConflictError(
      'database_in_use',
      `These applications use this database: ${applications.map(({ name }) => name).join(', ')}. Remove it from their configuration and deploy them, or stop them, then delete it.`,
      { applications: applications.map(({ id, name }) => ({ id, name })) },
    );
  if (copying) throw copyRunning();
  if (server && !server.ready)
    throw new ConflictError(
      'server_not_connected',
      `The server ${server.name} is not connected, and only it can delete this data. Try again once it is back.`,
    );
}

export type DeletionDecision =
  | { readonly kind: 'wait' }
  | { readonly kind: 'ask'; readonly step: DeletionStep }
  /** The data is gone: the records can go. */
  | { readonly kind: 'gone' }
  | { readonly kind: 'settle'; readonly failure: string };

const IN_FLIGHT: ReadonlySet<StepOutcome['state']> = new Set([
  'queued',
  'pending',
  'running',
  'compensating',
]);

/**
 * The next thing a deletion needs. Each step is asked once the one before succeeded: a server does
 * one action at a time, but not in the order they were asked. The records stay until it says that
 * the volume is gone, so nothing looks deleted while its data is there.
 */
export function planDeletion(steps: ReadonlyMap<string, StepOutcome>): DeletionDecision {
  for (const step of Object.keys(DELETION_STEPS) as DeletionStep[]) {
    const outcome = steps.get(step);
    if (!outcome) return { kind: 'ask', step };
    if (IN_FLIGHT.has(outcome.state)) return { kind: 'wait' };
    if (outcome.state !== 'succeeded') return { kind: 'settle', failure: failureOf(step, outcome) };
  }
  return { kind: 'gone' };
}

function failureOf(step: DeletionStep, { state, reason }: StepOutcome): string {
  const late = state === 'expired';
  if (step === 'erase' && late)
    return 'The server did not say in time whether the data is gone. Check that it is connected, then delete the database again.';
  const known = reason ? reasonText(reason) : null;
  const why = late ? 'the server did not answer in time' : known;
  // Before the last step, nothing was asked of the volume, and Docker never takes one in use.
  const sure = step !== 'erase' || reason === 'volume_in_use';
  return `The data ${sure ? 'is still' : 'may still be'} there. ${DELETION_STEPS[step]}${why ? `: ${why}` : ''}. Delete the database again, or start it.`;
}

/**
 * The confirmation that its server checks lasts five minutes, and passed while the container took
 * its time to stop or the server was away. Nothing was asked of the volume.
 */
export const CONFIRMATION_PASSED =
  'The data is still there. The five minutes of the confirmation passed before the volume could be deleted. Delete the database again, with a new confirmation, or start it.';
