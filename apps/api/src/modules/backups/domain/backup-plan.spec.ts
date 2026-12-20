import type { StepOutcome } from '../../deployments/domain/pipeline';
import { ACTION_REASONS } from '../../fleet/domain/agent-action';

import {
  assertCancellable,
  BACKUP_FAILURES,
  BACKUP_STATES,
  type BackupFailure,
  backupFailure,
  dumpFailure,
  failureText,
} from './backup';
import {
  type BackupContext,
  planBackup,
  RETRY_AFTER_MS,
  SERVER_PATIENCE_MS,
  SIGNED_FOR_MS,
} from './backup-plan';
import { PART_SIZE } from './backup-upload';

const NOW = new Date('2026-12-19T12:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const ARCHIVE = { sizeBytes: 5, sha256: 'a'.repeat(64), parts: 1 };
const RUNNING = { running: true, serverSeenAt: NOW };

type Changes = Partial<BackupContext['backup']>;
function plan(changes: Changes, observed: Omit<BackupContext, 'backup'> = {}) {
  return planBackup(
    {
      backup: {
        subject: 'database',
        state: 'starting',
        attempt: 1,
        cancelledAt: null,
        retryAt: null,
        partSizeBytes: PART_SIZE.min,
        updatedAt: NOW,
        ...changes,
      },
      source: RUNNING,
      ...observed,
    },
    NOW,
  );
}
const ended = (result: unknown, attempts = 1) => ({ ended: true, attempts, result });
const dump = (outcome: StepOutcome, changes: Changes = {}) =>
  plan({ state: 'copying', ...changes }, { dump: outcome });

describe('planBackup', () => {
  it('goes from one step to the next', () => {
    expect(plan({})).toEqual({ kind: 'operate' });
    expect(plan({}, { operation: { ended: false, attempts: 1, result: null } })).toEqual({
      kind: 'operate',
    });
    expect(plan({}, { operation: ended({ uploadId: 'u1' }) })).toEqual({
      kind: 'dump',
      uploadId: 'u1',
    });
    for (const state of ['queued', 'pending', 'running', 'compensating'] as const)
      expect(dump({ state })).toEqual({ kind: 'wait' });
    expect(plan({ state: 'copying' })).toEqual({ kind: 'wait' });
    // With the tables it counted, when it could.
    for (const tables of [0, 12])
      expect(dump({ state: 'succeeded', transfer: ARCHIVE, tables })).toMatchObject({ tables });
    expect(dump({ state: 'succeeded', transfer: ARCHIVE })).toEqual({
      kind: 'complete',
      archive: ARCHIVE,
      tables: null,
    });
    expect(plan({ state: 'completing' })).toEqual({ kind: 'operate' });
    expect(plan({ state: 'completing' }, { operation: ended({ completed: true }) })).toEqual({
      kind: 'end',
      state: 'succeeded',
      failure: null,
      clean: false,
    });
    for (const state of ['succeeded', 'failed', 'cancelled'] as const)
      expect(plan({ state })).toEqual({ kind: 'done' });
  });

  it('tries again later, three times, what may go better then', () => {
    const passing: BackupFailure[] = [
      'copy_interrupted',
      'copy_running',
      'database_not_ready',
      'storage_unreachable',
      'transfer_unsigned',
    ];
    for (const reason of passing)
      for (const [index, after] of RETRY_AFTER_MS.entries())
        expect(
          dump({ state: 'failed', reason: reason as 'copy_running' }, { attempt: index + 1 }),
        ).toEqual({
          kind: 'retry',
          failure: reason,
          at: new Date(NOW.getTime() + after),
          clean: true,
        });
    for (const reason of passing)
      expect(
        dump({ state: 'compensated', reason: reason as 'copy_running' }, { attempt: 4 }),
      ).toEqual({ kind: 'end', state: 'failed', failure: reason, clean: true });
    expect(
      plan({ state: 'completing' }, { operation: ended({ failure: 'archive_mismatch' }) }),
    ).toMatchObject({ kind: 'retry', failure: 'archive_mismatch' });
  });

  it('tries nothing again that would go the same way', () => {
    for (const [reason, failure] of [
      ['dump_failed', 'dump_failed'],
      ['storage_refused', 'storage_refused'],
      ['storage_full', 'storage_full'],
      ['storage_untrusted', 'storage_untrusted'],
      ['storage_address_refused', 'storage_address_refused'],
      ['transfer_refused', 'transfer_refused'],
      ['database_missing', 'database_missing'],
      ['unsupported_action', 'agent_outdated'],
      ['invalid_input', 'backup_failed'],
      ['unknown', 'backup_failed'],
      [null, 'backup_failed'],
    ] as const)
      expect(dump({ state: 'failed', reason }), String(reason)).toEqual({
        kind: 'end',
        state: 'failed',
        failure,
        clean: true,
      });
    // It says it succeeded, and not with what.
    expect(dump({ state: 'succeeded' })).toMatchObject({ kind: 'end', failure: 'backup_failed' });
  });

  it('gives a backup too large for its parts the largest ones, once', () => {
    const failed = { state: 'failed', reason: 'archive_too_large' } as const;
    expect(dump(failed)).toMatchObject({ kind: 'retry', failure: 'archive_too_large' });
    expect(dump(failed, { attempt: 2, partSizeBytes: PART_SIZE.max })).toMatchObject({
      kind: 'end',
      state: 'failed',
    });
  });

  it('cleans what a refused upload may have left, and nothing when there was none', () => {
    const refused = (result: unknown, attempts = 1) =>
      plan({}, { operation: ended(result, attempts) });
    expect(refused({ failure: 'storage_refused' })).toEqual({
      kind: 'end',
      state: 'failed',
      failure: 'storage_refused',
      clean: false,
    });
    expect(refused({ failure: 'storage_refused' }, 2)).toMatchObject({ clean: true });
    expect(refused({ failure: 'storage_unreachable' }, 3)).toMatchObject({
      kind: 'retry',
      clean: true,
    });
    // Ended unverified, seven days later.
    expect(refused(null)).toMatchObject({
      kind: 'retry',
      failure: 'storage_unreachable',
      clean: true,
    });
  });

  it('ends as cancelled whatever its server answers, once nothing writes any more', () => {
    const cancelled = { cancelledAt: ago(1000) };
    const clean = { kind: 'end', state: 'cancelled', failure: null, clean: true };
    expect(plan(cancelled)).toEqual({ kind: 'operate' });
    expect(plan(cancelled, { operation: ended({ uploadId: 'u1' }) })).toEqual(clean);
    expect(plan(cancelled, { operation: ended({ failure: 'storage_refused' }) })).toEqual({
      ...clean,
      clean: false,
    });
    expect(dump({ state: 'running' }, cancelled)).toEqual({ kind: 'wait' });
    for (const outcome of [
      { state: 'failed', reason: 'transfer_refused' },
      { state: 'succeeded', transfer: ARCHIVE },
      { state: 'expired' },
    ] as const)
      expect(dump(outcome, cancelled)).toEqual(clean);
    expect(dump({ state: 'running' }, { cancelledAt: ago(SIGNED_FOR_MS) })).toEqual(clean);
    expect(plan({ state: 'waiting', retryAt: NOW, ...cancelled })).toEqual({
      ...clean,
      clean: false,
    });
  });

  it('waits an hour for a server that went away, and longer for one that copies', () => {
    const away = (seenAt: Date | null, updatedAt = ago(10 * SERVER_PATIENCE_MS)) =>
      plan(
        { state: 'copying', updatedAt },
        { dump: { state: 'running' }, source: { running: true, serverSeenAt: seenAt } },
      );
    expect(away(NOW)).toEqual({ kind: 'wait' });
    expect(away(ago(SERVER_PATIENCE_MS - 1))).toEqual({ kind: 'wait' });
    for (const seenAt of [ago(SERVER_PATIENCE_MS), null])
      expect(away(seenAt)).toEqual({
        kind: 'end',
        state: 'failed',
        failure: 'server_unreachable',
        clean: true,
      });
    // Asked a moment ago, whatever was seen of the server before.
    expect(away(null, NOW)).toEqual({ kind: 'wait' });
    expect(dump({ state: 'expired' })).toMatchObject({ failure: 'server_unreachable' });
  });

  it('starts the next attempt on time, and only while the database runs', () => {
    const waiting = { state: 'waiting', attempt: 2, failure: 'copy_interrupted' } as const;
    const later = new Date(NOW.getTime() + 1);
    expect(plan({ ...waiting, retryAt: later })).toEqual({ kind: 'wait', until: later });
    expect(plan({ ...waiting, retryAt: NOW })).toEqual({ kind: 'start' });
    const stopped = { running: false, serverSeenAt: NOW };
    for (const source of [stopped, undefined]) {
      expect(plan({ ...waiting, retryAt: NOW }, { source })).toEqual({
        kind: 'end',
        state: 'failed',
        failure: 'database_stopped',
        clean: false,
      });
      expect(plan({}, { source, operation: ended({ uploadId: 'u1' }) })).toEqual({
        kind: 'end',
        state: 'failed',
        failure: 'database_stopped',
        clean: true,
      });
    }
  });
});

describe('planBackup for a volume', () => {
  const volume = (changes: Changes, observed: Omit<BackupContext, 'backup'> = {}) =>
    plan({ subject: 'volume', ...changes }, observed);
  const started = { operation: ended({ uploadId: 'u1' }) };

  it('ends once its volume is gone', () => {
    const gone = { kind: 'end', state: 'failed', failure: 'volume_removed' };
    for (const source of [{ running: false, serverSeenAt: NOW }, undefined]) {
      expect(volume({}, { source, ...started })).toMatchObject({ ...gone, clean: true });
      expect(volume({ state: 'waiting', retryAt: NOW }, { source })).toMatchObject({
        ...gone,
        clean: false,
      });
    }
  });

  it('never freezes an application that a deployment replaces', () => {
    const source = { ...RUNNING, deploying: true };
    expect(volume({}, { source, ...started })).toMatchObject({
      kind: 'retry',
      failure: 'application_deploying',
      clean: true,
    });
    // The next attempt is not spent on it either.
    expect(volume({ state: 'waiting', retryAt: NOW }, { source })).toEqual({ kind: 'wait' });
    expect(volume({ state: 'waiting', retryAt: NOW }, { source: RUNNING })).toEqual({
      kind: 'start',
    });
  });

  it('tries again when files went away, and not when the volume cannot be kept', () => {
    const failed = (reason: StepOutcome['reason']) =>
      volume({ state: 'copying' }, { dump: { state: 'compensated', reason } });
    expect(failed('volume_changed')).toMatchObject({ kind: 'retry', failure: 'volume_changed' });
    for (const reason of ['volume_missing', 'volume_unsupported', 'pause_too_long'] as const)
      expect(failed(reason)).toMatchObject({ kind: 'end', failure: reason });
  });
});

describe('why a backup failed', () => {
  it('is one of the fixed texts, whatever the code', () => {
    for (const reason of [...ACTION_REASONS, null])
      expect(BACKUP_FAILURES).toContain(dumpFailure(reason));
    for (const code of ['constructor', '__proto__', 'AccessDenied: AKIA', '', null])
      expect(backupFailure(code)).toBe('backup_failed');
    for (const failure of BACKUP_FAILURES) {
      expect(backupFailure(failure)).toBe(failure);
      expect(failureText(failure)).toMatch(/^[A-Z].*\.$/);
      expect(failure.length).toBeLessThanOrEqual(32);
    }
  });

  it('can be given up until its server sent it', () => {
    for (const state of BACKUP_STATES) {
      const endedAt = ['succeeded', 'failed', 'cancelled'].includes(state) ? NOW : null;
      const code = endedAt ? 'backup_ended' : 'backup_completing';
      const cancel = () => {
        assertCancellable({ state, endedAt });
      };
      if (endedAt || state === 'completing')
        expect(cancel).toThrow(expect.objectContaining({ code }));
      else expect(cancel).not.toThrow();
    }
  });
});
