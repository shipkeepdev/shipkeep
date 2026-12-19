import { ConflictError, Secret } from '@shipkeep/domain';

import type { ActionReason } from '../../fleet/domain/agent-action';

/**
 * Where a backup stands (ADR 0038, section 6). Its upload is started, its server copies, the
 * upload is completed; or the next attempt waits for its time. It ends in one of the last three.
 */
export const BACKUP_STATES = [
  'starting',
  'copying',
  'completing',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type BackupState = (typeof BACKUP_STATES)[number];

/** Why an attempt failed, in fixed words: nothing a server or a storage said is ever repeated. */
const FAILURES = {
  dump_failed: "The database's dump failed. Its logs may say why.",
  dump_view_broken:
    'A view of the database refers to something that no longer exists, so the engine dumps nothing. Remove it or repair it, then back the database up.',
  dump_collection_renamed:
    'A collection was renamed while the database was backed up, as an aggregation that ends with $out does, and the engine cannot end a backup then.',
  dump_outlived_changes:
    'The backup lasted longer than the database keeps its changes, so it could not end at one instant. Back it up when less is written to it, or use a database with a larger disk.',
  database_not_ready: 'The database did not accept connections.',
  database_missing: 'The database does not exist in its container.',
  database_denied: "The database refuses its administrator's password.",
  database_stopped: 'The database no longer runs: start it, then back it up.',
  copy_running: 'Its server still runs another backup or a restore of this database.',
  copy_interrupted: "The server's agent stopped during the backup.",
  storage_refused:
    'The storage refused the backup: check the credentials and the permissions of the backup target.',
  storage_full: 'There is no space left in the bucket.',
  storage_unreachable: 'The storage did not answer.',
  storage_untrusted: 'The certificate of the storage is not trusted.',
  storage_address_refused:
    'The storage is not at an address that may be reached. One on a private network needs a setting of the control plane and one of the server.',
  transfer_unsigned: 'The server could not ask the control plane where to write the backup.',
  transfer_refused: 'The server refused the addresses it was given to write the backup.',
  archive_too_large: 'The backup is larger than the 625 GiB that one upload holds.',
  archive_mismatch: 'The bucket does not hold what the server sent.',
  target_removed: 'The backup target was removed.',
  server_unreachable: 'The server stopped answering.',
  agent_outdated:
    "The server's agent is too old to back up a database. Upgrade it on the Servers page, then try again.",
  backup_failed: 'The backup failed on the server.',
} as const;
export type BackupFailure = keyof typeof FAILURES;
export const BACKUP_FAILURES = Object.keys(FAILURES) as BackupFailure[];

export function failureText(failure: BackupFailure): string {
  return FAILURES[failure];
}
/** A stored code, or that of a server's answer: what is not listed here is `backup_failed`. */
export function backupFailure(code: string | null): BackupFailure {
  return BACKUP_FAILURES.find((known) => known === code) ?? 'backup_failed';
}
/** What an action's reason says of a backup. */
export function dumpFailure(reason: ActionReason | null): BackupFailure {
  return reason === 'unsupported_action' ? 'agent_outdated' : backupFailure(reason);
}

/** What another attempt, from the beginning, may well not meet again. */
export const PASSING: ReadonlySet<BackupFailure> = new Set<BackupFailure>([
  'dump_collection_renamed',
  'copy_interrupted',
  'copy_running',
  'database_not_ready',
  'storage_unreachable',
  'transfer_unsigned',
  'archive_mismatch',
]);

/** A backup of a managed database, as stored: everything but the random bytes it starts with. */
export interface Backup {
  readonly id: string;
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  /** Null once the database is deleted, as `targetId` once the target is: a backup outlives both. */
  readonly databaseId: string | null;
  readonly databaseName: string;
  readonly engine: string;
  readonly major: string;
  /** What the database had then: a new one it is restored into gets as much by default. */
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
  readonly targetId: string | null;
  readonly endpoint: string;
  readonly bucket: string;
  readonly objectKey: string;
  readonly state: BackupState;
  readonly failure: BackupFailure | null;
  readonly attempt: number;
  readonly cancelledAt: Date | null;
  readonly retryAt: Date | null;
  readonly operationId: string | null;
  readonly actionId: string | null;
  readonly uploadId: string | null;
  readonly partSizeBytes: number;
  readonly sizeBytes: number | null;
  readonly sha256: string | null;
  readonly parts: number | null;
  /** The tables its server counted, which a restore brings back; null when it could not. */
  readonly tables: number | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly endedAt: Date | null;
  /** Asked for by a schedule; `scheduleId` is which one, until it is removed. */
  readonly scheduled: boolean;
  readonly scheduleId: string | null;
  /** Since when retention or a person removed it: nothing shows or counts it any more. */
  readonly deletedAt: Date | null;
}

/**
 * The states in which the server may be at work on the database, so that nothing else may stop or
 * change it. Once its copy is sent, the rest is between the control plane and the storage.
 */
export const COPYING: readonly BackupState[] = ['starting', 'copying'];

/** The key of an attempt's action: one that ends wakes the backup it names. */
export function dumpKey({ id, attempt }: Pick<Backup, 'id' | 'attempt'>): string {
  return `bk:${id}:${String(attempt)}`;
}

/**
 * The archive's first line, inside the encryption, with the backup's 32 random bytes in
 * hexadecimal. Anyone with the public key can encrypt a file: only the server that made this
 * backup was given these, so a restore refuses another.
 */
export function firstLine(
  { id, engine, major }: Pick<Backup, 'id' | 'engine' | 'major'>,
  secret: Secret,
): Secret {
  return new Secret(`shipkeep-backup 1 ${id} ${engine}-${major} ${secret.expose()}`);
}

/** Refuses to give up a backup that has ended, or that is only being put together. */
export function assertCancellable({ state, endedAt }: Pick<Backup, 'state' | 'endedAt'>): void {
  if (endedAt) throw new ConflictError('backup_ended', 'This backup has already ended.', { state });
  if (state === 'completing')
    throw new ConflictError(
      'backup_completing',
      'The server has sent this backup, and the storage is putting it together: it ends in a moment.',
      { state },
    );
}
