import type { SentArchive, StepOutcome } from '../../deployments/domain/pipeline';

import { type Backup, type BackupFailure, dumpFailure, PASSING } from './backup';
import { PART_SIZE, uploadCompleted, uploadStarted } from './backup-upload';

const MINUTE = 60_000;
/** When each new attempt starts, after the one before it failed: at most this many times. */
export const RETRY_AFTER_MS = [MINUTE, 5 * MINUTE, 15 * MINUTE] as const;
/** How long a server that went away may still come back before its backup is given up. */
export const SERVER_PATIENCE_MS = 60 * MINUTE;
/** How long the addresses signed for a server last: then it writes nothing more. */
export const SIGNED_FOR_MS = 15 * MINUTE;

export interface BackupContext {
  readonly backup: Pick<
    Backup,
    'subject' | 'state' | 'attempt' | 'cancelledAt' | 'retryAt' | 'partSizeBytes' | 'updatedAt'
  >;
  /** The external operation of its step: what it answered once it ended, null when it never knew. */
  readonly operation?:
    { readonly ended: boolean; readonly attempts: number; readonly result: unknown } | undefined;
  /** What its server answered to the copy. */
  readonly dump?: StepOutcome | undefined;
  /** What it copies, unless that was deleted: whether it can be copied now. */
  readonly source?:
    | {
        readonly running: boolean;
        /** A deployment replaces what the backup would freeze: one waits for the other. */
        readonly deploying?: boolean;
        readonly serverSeenAt: Date | null;
      }
    | undefined;
}

/** Whether the attempt may have left something in the bucket, which then goes. */
interface Left {
  readonly clean: boolean;
}
export type BackupDecision =
  | { readonly kind: 'done' }
  | { readonly kind: 'wait'; readonly until?: Date }
  /** Its external operation has not ended: it is run, or left to the attempt that runs it. */
  | { readonly kind: 'operate' }
  | { readonly kind: 'dump'; readonly uploadId: string }
  | {
      readonly kind: 'complete';
      readonly archive: SentArchive;
      /** What its server counted while it made it; null when it did not. */
      readonly tables: number | null;
    }
  /** Another attempt, from the beginning. */
  | { readonly kind: 'start' }
  | ({ readonly kind: 'retry'; readonly failure: BackupFailure; readonly at: Date } & Left)
  | ({
      readonly kind: 'end';
      readonly state: 'succeeded' | 'failed' | 'cancelled';
      readonly failure: BackupFailure | null;
    } & Left);

/**
 * What a backup needs next, as a pure function of what was observed: it goes on from anywhere after
 * a restart. Every attempt that does not succeed ends with what it left in the bucket removed.
 */
export function planBackup(context: BackupContext, now: Date): BackupDecision {
  const { backup, operation, dump, source } = context;
  const { state, cancelledAt, retryAt } = backup;
  const fail = (failure: BackupFailure, clean = true) => failed(backup, failure, clean, now);
  const gone = backup.subject === 'volume' ? 'volume_removed' : 'database_stopped';
  const end = (how: 'succeeded' | 'cancelled', clean: boolean): BackupDecision => ({
    kind: 'end',
    state: how,
    failure: null,
    clean,
  });
  switch (state) {
    case 'starting': {
      if (!operation?.ended) return { kind: 'operate' };
      const started = uploadStarted(operation.result) ?? {
        failure: 'storage_unreachable' as const,
      };
      if ('failure' in started) {
        // Refused at once, there is nothing. Otherwise the storage may have started one unheard.
        const clean = started.failure === 'storage_unreachable' || operation.attempts > 1;
        return cancelledAt ? end('cancelled', clean) : fail(started.failure, clean);
      }
      if (cancelledAt) return end('cancelled', true);
      if (!source?.running) return fail(gone);
      if (source.deploying) return fail('application_deploying');
      return { kind: 'dump', uploadId: started.uploadId };
    }
    case 'copying': {
      if (dump && ENDED.has(dump.state)) {
        // Whatever it answered, nobody wants it any more.
        if (cancelledAt) return end('cancelled', true);
        if (dump.state === 'succeeded')
          return dump.transfer
            ? { kind: 'complete', archive: dump.transfer, tables: dump.tables ?? null }
            : fail('backup_failed');
        if (dump.state === 'expired') return fail('server_unreachable');
        return fail(dumpFailure(dump.reason ?? null));
      }
      // A server that is away hears nothing of it, and cannot write once its addresses lapsed.
      if (cancelledAt && now.getTime() - cancelledAt.getTime() >= SIGNED_FOR_MS)
        return end('cancelled', true);
      const seen = Math.max(source?.serverSeenAt?.getTime() ?? 0, backup.updatedAt.getTime());
      if (now.getTime() - seen >= SERVER_PATIENCE_MS) return fail('server_unreachable');
      return { kind: 'wait' };
    }
    case 'completing': {
      if (!operation?.ended) return { kind: 'operate' };
      const completed = uploadCompleted(operation.result);
      if (completed && 'completed' in completed) return end('succeeded', false);
      return fail(completed?.failure ?? 'storage_unreachable');
    }
    case 'waiting':
      if (cancelledAt) return end('cancelled', false);
      if (retryAt && now < retryAt) return { kind: 'wait', until: retryAt };
      if (!source?.running) return fail(gone, false);
      return source.deploying ? { kind: 'wait' } : { kind: 'start' };
    default:
      return { kind: 'done' };
  }
}

const ENDED: ReadonlySet<StepOutcome['state']> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'compensated',
  'expired',
]);

/** Tries again later what may go better then, at most three times. */
function failed(
  { attempt, partSizeBytes }: Pick<Backup, 'attempt' | 'partSizeBytes'>,
  failure: BackupFailure,
  clean: boolean,
  now: Date,
): BackupDecision {
  const helps =
    PASSING.has(failure) ||
    // The next attempt has the largest parts.
    (failure === 'archive_too_large' && partSizeBytes < PART_SIZE.max);
  const after = RETRY_AFTER_MS.at(attempt - 1);
  return helps && after !== undefined
    ? { kind: 'retry', failure, at: new Date(now.getTime() + after), clean }
    : { kind: 'end', state: 'failed', failure, clean };
}
