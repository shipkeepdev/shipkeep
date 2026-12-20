/**
 * The upload of one backup's archive (ADR 0038, section 6): where it goes, the size of its parts,
 * and the three things the control plane does to it outside PostgreSQL, as external operations
 * (ADR 0036). A server only writes the parts, at addresses signed for it.
 */

import type { BackupSubject } from './backup';

const MiB = 2 ** 20;
/** What the agent accepts, and keeps in its memory, one part at a time. */
export const PART_SIZE = { min: 16 * MiB, max: 64 * MiB } as const;
/** What S3 accepts in one upload. */
export const MAX_PARTS = 10_000;

/**
 * The size of every part but the last, in whole MiB: the smallest one in which an archive of
 * `expectedBytes` still fits twice, since what was measured may have grown.
 */
export function partSize(expectedBytes: number): number {
  const needed = Math.ceil((2 * expectedBytes) / MAX_PARTS / MiB) * MiB;
  return Math.min(Math.max(needed, PART_SIZE.min), PART_SIZE.max);
}

/** Plain segments that need no escaping in an address, none of which starts with a dot. */
const OBJECT_KEY = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const MAX_KEY = 1024;

/**
 * The archive's name in its bucket, which a person can find by hand: the folder of the database or of
 * the volume, then when the backup was asked. Each attempt has a key of its own, so whatever is found under one
 * belongs to that attempt alone.
 */
export function archiveKey(archive: {
  readonly prefix: string;
  readonly of: BackupSubject;
  readonly backupId: string;
  readonly attempt: number;
  readonly createdAt: Date;
}): string {
  const { prefix, of, backupId, attempt, createdAt } = archive;
  const at = createdAt
    .toISOString()
    .replace(/\.[0-9]{3}Z$/, 'Z')
    .replaceAll(/[-:]/g, '');
  const [folder, extension] =
    of.subject === 'database'
      ? [`databases/${of.databaseName}-${String(of.databaseId)}`, 'dump']
      : [
          `volumes/${of.applicationName ? `${of.applicationName}-` : ''}${of.volumeName}-${String(of.volumeId)}`,
          'tar',
        ];
  return `${prefix}${folder}/${at}-${backupId}-${String(attempt)}.${extension}.age`;
}

/** Why the storage did not do what the control plane asked, in the words the agent uses too. */
export const STORAGE_FAILURES = [
  'storage_refused',
  'storage_full',
  'storage_unreachable',
  'storage_untrusted',
  'storage_address_refused',
] as const;
export type StorageFailure = (typeof STORAGE_FAILURES)[number];

/** Why an upload was not started or completed, whether its storage said so or not. */
const UPLOAD_FAILURES = [...STORAGE_FAILURES, 'archive_mismatch', 'target_removed'] as const;
export type UploadFailure = (typeof UPLOAD_FAILURES)[number];

/** What an operation on an upload names: never a credential, an address or a key of age. */
export interface UploadSubject {
  readonly backupId: string;
  readonly targetId: string;
  readonly objectKey: string;
}
/** An upload to complete, with what its server says it sent. */
export interface UploadCompletion extends UploadSubject {
  readonly uploadId: string;
  readonly parts: number;
  readonly partSizeBytes: number;
  readonly sizeBytes: number;
}
/** An upload the storage started, or why there is none. */
export type UploadStarted = { readonly uploadId: string } | { readonly failure: UploadFailure };
export type UploadCompleted = { readonly completed: true } | { readonly failure: UploadFailure };
/** Whether nothing is left under the key: not when the target is gone, or keeps what it holds. */
export interface UploadRemoved {
  readonly removed: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Opaque, from the storage: bounded so that 32 signed addresses fit in one answer. */
const UPLOAD_ID = /^[!-~]{1,1024}$/;

const fields = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
const whole = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max;

export function isUploadId(value: unknown): value is string {
  return typeof value === 'string' && UPLOAD_ID.test(value);
}

/** A stored subject, or undefined when it is not one this control plane writes. */
export function uploadSubject(value: unknown): UploadSubject | undefined {
  const { backupId, targetId, objectKey } = fields(value);
  if (typeof backupId !== 'string' || !UUID.test(backupId)) return undefined;
  if (typeof targetId !== 'string' || !UUID.test(targetId)) return undefined;
  if (typeof objectKey !== 'string' || objectKey.length > MAX_KEY || !OBJECT_KEY.test(objectKey))
    return undefined;
  return { backupId, targetId, objectKey };
}

export function uploadCompletion(value: unknown): UploadCompletion | undefined {
  const subject = uploadSubject(value);
  const { uploadId, parts, partSizeBytes, sizeBytes } = fields(value);
  if (
    !subject ||
    !isUploadId(uploadId) ||
    !whole(parts, MAX_PARTS) ||
    !whole(partSizeBytes, PART_SIZE.max) ||
    !whole(sizeBytes, Number.MAX_SAFE_INTEGER)
  )
    return undefined;
  return { ...subject, uploadId, parts, partSizeBytes, sizeBytes };
}

const failureOf = (value: unknown): { readonly failure: UploadFailure } | undefined => {
  const failure = UPLOAD_FAILURES.find((known) => known === fields(value)['failure']);
  return failure && { failure };
};
export function uploadStarted(value: unknown): UploadStarted | undefined {
  const { uploadId } = fields(value);
  return isUploadId(uploadId) ? { uploadId } : failureOf(value);
}
export function uploadCompleted(value: unknown): UploadCompleted | undefined {
  return fields(value)['completed'] === true ? { completed: true } : failureOf(value);
}
export function uploadRemoved(value: unknown): UploadRemoved | undefined {
  const { removed } = fields(value);
  return typeof removed === 'boolean' ? { removed } : undefined;
}

/** A part as the storage has it. */
export interface StoredPart {
  readonly number: number;
  readonly etag: string;
  readonly bytes: number;
}

/**
 * Whether the storage holds exactly what the server says it sent: as many parts, numbered from 1
 * without a gap, each of the size chosen for the backup but the last, and the same total.
 */
export function partsMatch(
  stored: readonly StoredPart[],
  sent: Pick<UploadCompletion, 'parts' | 'partSizeBytes' | 'sizeBytes'>,
): boolean {
  return (
    stored.length === sent.parts &&
    stored.every(
      ({ number, bytes }, index) =>
        number === index + 1 && (number === sent.parts || bytes === sent.partSizeBytes),
    ) &&
    stored.reduce((total, { bytes }) => total + bytes, 0) === sent.sizeBytes
  );
}
