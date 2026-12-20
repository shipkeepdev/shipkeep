import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import { ExternalOperations } from '../../operations/application/external-operations';
import type { ClaimFence } from '../../operations/application/ports';
import type { ExternalOperation, OperationKind } from '../../operations/domain/external-operation';
import {
  partsMatch,
  uploadCompleted,
  uploadCompletion,
  type UploadCompleted,
  type UploadCompletion,
  type UploadFailure,
  uploadRemoved,
  type UploadRemoved,
  uploadStarted,
  type UploadStarted,
  uploadSubject,
  type UploadSubject,
} from '../domain/backup-upload';

import {
  type ArchivePlace,
  BACKUP_STORAGE,
  BACKUP_TARGET_STORE,
  BACKUP_TRANSACTION,
  type BackupStorage,
  BackupStorageError,
  type BackupTargetStore,
  type BackupTransaction,
} from './ports';

/** How many times an upload is asked of a storage that does not answer, before the attempt fails. */
const STARTS = 3;
/**
 * How long a completion waits for a storage that does not answer. Every part is there by then, so
 * giving up throws a whole copy away.
 */
export const COMPLETION_PATIENCE_MS = 60 * 60_000;

export type UploadOperation<Intent = UploadSubject> = ExternalOperation<Intent>;

/**
 * The changes a backup makes in its bucket (ADR 0038, section 6), as external operations (ADR
 * 0036): recorded before the storage is asked, made outside any transaction, audited once. A
 * control plane killed between two of these finds what the last one did, since the key is that
 * attempt's alone: an upload found under it is the one that was started, an archive under it is
 * the one that was completed, and a removal leaves neither. So an attempt that fails lets the next
 * one take over at once.
 */
@Injectable()
export class BackupUploads implements OnModuleInit {
  constructor(
    @Inject(BACKUP_STORAGE) private readonly storage: BackupStorage,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    private readonly operations: ExternalOperations,
  ) {}

  onModuleInit(): void {
    this.operations.register<UploadSubject, UploadStarted>('backup_upload_start', {
      releaseOnFailure: true,
      intent: uploadSubject,
      result: uploadStarted,
      apply: (operation, fence) => this.start(operation, fence),
      completed: (operation, result, now) => [ended('started', operation, result, now)],
      unverified: (operation, now) => [unverified(operation, now)],
    });
    this.operations.register<UploadCompletion, UploadCompleted>('backup_upload_completion', {
      releaseOnFailure: true,
      intent: uploadCompletion,
      result: uploadCompleted,
      apply: (operation, fence) => this.complete(operation, fence),
      completed: (operation, result, now) => [ended('completed', operation, result, now)],
      unverified: (operation, now) => [unverified(operation, now)],
    });
    this.operations.register<UploadSubject, UploadRemoved>('backup_removal', {
      releaseOnFailure: true,
      intent: uploadSubject,
      result: uploadRemoved,
      apply: (operation, fence) => this.remove(operation, fence),
      completed: (operation, { removed }, now) => [
        event(removed ? 'backup.upload_removed' : 'backup.upload_left', operation, now),
      ],
      unverified: (operation, now) => [unverified(operation, now)],
    });
  }

  private async start(operation: UploadOperation, fence: ClaimFence): Promise<UploadStarted> {
    const { signal } = fence;
    const place = await this.place(operation);
    if (!place) return { failure: 'target_removed' };
    try {
      // The attempt before this one may have started it, and stopped before it could say so.
      const found = operation.attempts > 1 ? await this.storage.uploads(place, signal) : [];
      return { uploadId: found.at(0) ?? (await this.storage.start(place, signal)) };
    } catch (error: unknown) {
      if (!refused(error) && (operation.attempts < STARTS || !fence.inTime())) throw error;
      return { failure: failureOf(error) };
    }
  }

  /**
   * Nothing is put together before the storage listed what it holds: as many parts as the server
   * says it sent, of the sizes it says. Its SHA-256 is the server's word until a restore reads the
   * archive, as a storage does not know it.
   */
  private async complete(
    operation: UploadOperation<UploadCompletion>,
    fence: ClaimFence,
  ): Promise<UploadCompleted> {
    const { intent, createdAt } = operation;
    const { signal } = fence;
    const place = await this.place(operation);
    if (!place) return { failure: 'target_removed' };
    /** Whether the storage only failed to answer, and is still given time to. */
    const again = (error: unknown) =>
      !refused(error) &&
      (Date.now() - createdAt.getTime() < COMPLETION_PATIENCE_MS || !fence.inTime());
    try {
      const parts = await this.storage.parts(place, intent.uploadId, signal);
      if (parts) {
        if (!partsMatch(parts, intent)) return { failure: 'archive_mismatch' };
        await this.storage.complete(place, intent.uploadId, parts, signal);
      }
      // Without its upload, an earlier attempt completed it. Either way the archive is there, whole.
      if ((await this.storage.size(place, signal)) !== intent.sizeBytes)
        return { failure: 'archive_mismatch' };
    } catch (error: unknown) {
      if (again(error)) throw error;
      return { failure: failureOf(error) };
    }
    // An upload whose first answer was lost was started twice. Its stray costs no one a backup, which is
    // there, whole: past that time, the storage is left with it.
    await this.abortAll(place, signal).catch((error: unknown) => {
      if (again(error)) throw error;
    });
    return { completed: true };
  }

  /**
   * Leaves nothing under the key of an attempt that failed, of a backup that was cancelled, or of
   * one to delete: its uploads, then its archive. It goes on until the storage lets it.
   */
  private async remove(operation: UploadOperation, { signal }: ClaimFence): Promise<UploadRemoved> {
    const place = await this.place(operation);
    // Its credentials went with the target: what is there stays.
    if (!place) return { removed: false };
    await this.abortAll(place, signal);
    // A part that was being written while its upload was aborted may have outlived it.
    if ((await this.storage.uploads(place, signal)).length)
      throw new BackupStorageError('storage_unreachable');
    if ((await this.storage.size(place, signal)) === undefined) return { removed: true };
    try {
      await this.storage.remove(place, signal);
      return { removed: true };
    } catch (error: unknown) {
      // These credentials cannot delete: the bucket removes old archives itself.
      if (place.retention === 'bucket' && refused(error)) return { removed: false };
      throw error;
    }
  }

  private async abortAll(place: ArchivePlace, signal: AbortSignal): Promise<void> {
    for (const upload of await this.storage.uploads(place, signal))
      await this.storage.abort(place, upload, signal);
  }

  /** Where the archive is, with the credentials of now: they may have been replaced since. */
  private place({ organizationId, intent }: UploadOperation) {
    const { targetId, objectKey } = intent;
    return this.transaction.runTenant(organizationId, async () => {
      const target = await this.targets.find(organizationId, targetId);
      const credentials = await this.targets.credentials(organizationId, targetId);
      if (!target || !credentials) return undefined;
      const place: ArchivePlace = { location: target, credentials, key: objectKey };
      return { ...place, retention: target.retention };
    });
  }
}

/** Whether the storage said no, which asking again does not change, rather than nothing. */
function refused(error: unknown): boolean {
  return error instanceof BackupStorageError && error.failure !== 'storage_unreachable';
}
/** As an outcome. Anything but the storage's answer is thrown. */
function failureOf(error: unknown): UploadFailure {
  if (error instanceof BackupStorageError) return error.failure;
  throw error;
}

const STEPS: Readonly<Partial<Record<OperationKind, string>>> = {
  backup_upload_start: 'start',
  backup_upload_completion: 'completion',
  backup_removal: 'removal',
};

function ended(
  what: 'started' | 'completed',
  operation: UploadOperation,
  result: UploadStarted | UploadCompleted,
  now: Date,
): DomainEvent {
  return 'failure' in result
    ? event('backup.upload_failed', operation, now, {
        step: STEPS[operation.kind],
        reason: result.failure,
      })
    : event(`backup.upload_${what}`, operation, now);
}

function unverified(operation: UploadOperation, now: Date): DomainEvent {
  return event('backup.upload_unverified', operation, now, { step: STEPS[operation.kind] });
}

/** Where the archive is and what became of it: never an upload's id, an address or a credential. */
function event(
  type: string,
  { organizationId, intent }: UploadOperation,
  now: Date,
  payload: Readonly<Record<string, unknown>> = {},
): DomainEvent {
  const { backupId, targetId, objectKey } = intent;
  return createEvent({
    type,
    organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'backup', id: backupId },
    payload: { backupId, targetId, objectKey, ...payload },
    occurredAt: now,
  });
}
