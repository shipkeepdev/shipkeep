import { ConflictError } from '@shipkeep/domain';

import { APART_REASONS, type LeftBehind } from '../../deployments/domain/databases';

import type { Backup } from './backup';

/**
 * Where a restore stands (ADR 0038, section 7). The data goes into a volume that nothing else uses;
 * then, in place only, that volume takes over from the one there is, and the applications that it
 * left out of reach are deployed again. It ends in one of the last three: `incomplete` when the
 * restored data serves, and some applications do not reach it.
 */
export const RESTORE_STATES = [
  'restoring',
  'switching',
  'redeploying',
  'succeeded',
  'incomplete',
  'failed',
] as const;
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
  /** Why it failed or is incomplete, in fixed words; null in every other state. */
  readonly failure: string | null;
  /** When it is incomplete: the applications that do not reach the data, and why. */
  readonly applications: readonly LeftBehind[] | null;
  /** Its volume may hold part of the backup: no other restore starts on it. */
  readonly soiled: boolean;
  /** In place: the container that fills the volume, then serves from it. */
  readonly allocationId: string | null;
  /** In place, once it took over: what served before, where it goes back when it does not run. */
  readonly previousAllocationId: string | null;
  readonly previousVolumeId: string | null;
  /** What served before ran then, so it runs again if it comes back. */
  readonly resumes: boolean;
  /** Its server stopped it for the switch. Otherwise it may still run there, and be written to. */
  readonly previousStopped: boolean;
  /** In place: since when the restored data serves, whatever happens to the database later. */
  readonly servedAt: Date | null;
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
    'A restore, or a restore test, reads this backup now: wait until it ends, then delete the backup.',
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

/** Applications as stored; null when they are none that this release writes. */
export function leftBehind(value: unknown): readonly LeftBehind[] | null {
  if (!Array.isArray(value)) return null;
  return (value as unknown[]).flatMap((entry) => {
    const { id, name, reason, message } = (entry ?? {}) as Record<string, unknown>;
    return typeof id === 'string' && typeof name === 'string' && typeof message === 'string'
      ? [{ id, name, message, reason: APART_REASONS.find((one) => one === reason) ?? 'other' }]
      : [];
  });
}

/** A restore as its table stores it: its state and the applications left behind, as written. */
export type StoredRestore = Omit<Restore, 'state' | 'applications'> & {
  readonly state: string;
  readonly applications: unknown;
  readonly ordinal?: unknown;
};

/** A stored restore. A state the schema would refuse reads as failed, never as under way. */
export function storedRestore({ ordinal: _order, ...row }: StoredRestore): Restore {
  return {
    ...row,
    applications: leftBehind(row.applications),
    // The column's CHECK holds the same list.
    state: RESTORE_STATES.find((state) => state === row.state) ?? 'failed',
  };
}
