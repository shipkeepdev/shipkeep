import { ConflictError } from '@shipkeep/domain';

import type { Backup } from './backup';

/**
 * Where a restore stands (ADR 0038, section 7). The data goes into a volume that nothing else uses;
 * then, in place only, that volume takes over from the one there is. It ends in one of the last two.
 */
export const RESTORE_STATES = ['restoring', 'switching', 'succeeded', 'failed'] as const;
export type RestoreState = (typeof RESTORE_STATES)[number];

/** A restore of a backup, as stored. Its environment is where the data goes. */
export interface Restore {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly backupId: string;
  /** The one it is for: a database, or an application with the deployment that brings it there. */
  readonly databaseId: string | null;
  readonly applicationId: string | null;
  readonly deploymentId: string | null;
  /** The volume it fills; null once that one is deleted. */
  readonly volumeId: string | null;
  /** The name that volume has for its owner, or will have once it took over. */
  readonly volumeName: string;
  /** It takes the place of the data there is, once it is restored beside it. */
  readonly inPlace: boolean;
  readonly state: RestoreState;
  /** Why it failed, in fixed words; null in every other state. */
  readonly failure: string | null;
  /** Its volume may hold part of the backup: no other restore starts on it. */
  readonly soiled: boolean;
  /** The action of its server that reads the archive, once it is asked. */
  readonly actionId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly endedAt: Date | null;
}

/** Refuses a backup that cannot be restored, whoever asks and wherever it would go. */
export function assertRestorable({ state, targetId }: Pick<Backup, 'state' | 'targetId'>): void {
  if (state !== 'succeeded')
    throw new ConflictError(
      'backup_not_succeeded',
      'Only a backup that succeeded can be restored.',
      { state },
    );
  if (targetId === null) throw restoredTargetRemoved();
}

export function restoredTargetRemoved(): ConflictError {
  return new ConflictError(
    'backup_target_removed',
    'The target of this backup was removed, and the key that opens its archive with it. If the archive is still in its bucket, only the recovery key opens it, by hand.',
  );
}

/** What nothing removes while a restore reads it. */
export function backupRestoring(): ConflictError {
  return new ConflictError(
    'backup_restoring',
    'A restore reads this backup now: wait until it ends, then delete the backup.',
  );
}

/** The bytes one request reads, both ends included. */
export interface ArchiveRange {
  readonly number: number;
  readonly first: number;
  readonly last: number;
}
/**
 * The ranges of an archive that its server asks for, which has the parts it was sent in. Undefined
 * when one of them is past its end.
 */
export function archiveRanges(
  { sizeBytes, partSizeBytes }: Pick<Backup, 'sizeBytes' | 'partSizeBytes'>,
  firstPart: number,
  count: number,
): ArchiveRange[] | undefined {
  if (sizeBytes === null || (firstPart + count - 2) * partSizeBytes >= sizeBytes) return undefined;
  return Array.from({ length: count }, (_, index) => {
    const first = (firstPart - 1 + index) * partSizeBytes;
    return {
      number: firstPart + index,
      first,
      last: Math.min(first + partSizeBytes, sizeBytes) - 1,
    };
  });
}
