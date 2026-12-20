import type { Secret } from '@shipkeep/domain';

import type { AgentActions } from '../../fleet/application/agent-actions';
import type { Backup } from '../domain/backup';
import type { BackupSchedule } from '../domain/backup-schedule';
import type {
  BackupCredentials,
  BackupKeyPair,
  BackupLocation,
  BackupRetention,
  BackupTarget,
} from '../domain/backup-target';
import type { StorageFailure, StoredPart } from '../domain/backup-upload';
import type { ArchiveRange, Restore } from '../domain/restore';
import type { LastTest, RestoreTest } from '../domain/restore-test';

export const BACKUP_TARGET_STORE = Symbol('BackupTargetStore');
/** Every method runs inside `runTenant` for the organization. The store encrypts and decrypts. */
export interface BackupTargetStore {
  /** Serializes the changes of one organization's targets until the transaction ends. */
  lock(organizationId: string): Promise<void>;
  /** All of them, by name. */
  list(organizationId: string): Promise<BackupTarget[]>;
  find(organizationId: string, id: string): Promise<BackupTarget | undefined>;
  insert(
    organizationId: string,
    target: BackupLocation & {
      readonly name: string;
      readonly retention: BackupRetention;
      readonly isDefault: boolean;
    },
    secrets: { readonly credentials: BackupCredentials; readonly keys: BackupKeyPair },
    now: Date,
  ): Promise<BackupTarget>;
  /**
   * Changes the target `current` as it was read; undefined when it was removed, or its credentials
   * were replaced, meanwhile. `tested`: the change passed its test.
   */
  update(
    organizationId: string,
    current: BackupTarget,
    change: {
      readonly name: string;
      readonly retention: BackupRetention;
      readonly credentials?: BackupCredentials | undefined;
      readonly tested: boolean;
    },
    now: Date,
  ): Promise<BackupTarget | undefined>;
  /** Makes `id` the organization's only default. */
  makeDefault(organizationId: string, id: string, now: Date): Promise<void>;
  remove(organizationId: string, id: string): Promise<void>;
  /** The decrypted credentials, to sign a request. */
  credentials(organizationId: string, id: string): Promise<BackupCredentials | undefined>;
  /** The decrypted identity, for a restore. No route reads it. */
  identity(organizationId: string, id: string): Promise<Secret | undefined>;
}

export const BACKUP_TARGET_TESTER = Symbol('BackupTargetTester');
/** Asks the storage, never inside a transaction. */
export interface BackupTargetTester {
  /**
   * Writes a small object as a backup is written (an upload in parts), reads it back and deletes
   * it. Throws `BackupTargetTestError` with what is missing. With the retention left to the
   * bucket, an object that cannot be deleted is accepted, and stays.
   */
  test(
    location: BackupLocation,
    credentials: BackupCredentials,
    retention: BackupRetention,
  ): Promise<void>;
}

/** Where one archive is in a target's bucket, with what signs the requests about it. */
export interface ArchivePlace {
  readonly location: BackupLocation;
  readonly credentials: BackupCredentials;
  readonly key: string;
}
/** What the storage answered, in one fixed word: its own text may quote the request. */
export class BackupStorageError extends Error {
  constructor(readonly failure: StorageFailure) {
    super(`backup storage: ${failure}`);
    this.name = 'BackupStorageError';
  }
}
export const BACKUP_STORAGE = Symbol('BackupStorage');
/**
 * The uploads and the archives of a target, never asked inside a transaction. Each method throws a
 * `BackupStorageError`, and stops when `signal` aborts.
 */
export interface BackupStorage {
  /** The unfinished uploads of that very key. */
  uploads(place: ArchivePlace, signal: AbortSignal): Promise<string[]>;
  start(place: ArchivePlace, signal: AbortSignal): Promise<string>;
  /** The parts the storage holds, in their order; undefined when it has no such upload. */
  parts(
    place: ArchivePlace,
    uploadId: string,
    signal: AbortSignal,
  ): Promise<StoredPart[] | undefined>;
  complete(
    place: ArchivePlace,
    uploadId: string,
    parts: readonly StoredPart[],
    signal: AbortSignal,
  ): Promise<void>;
  /** Nothing when there is no such upload any more. */
  abort(place: ArchivePlace, uploadId: string, signal: AbortSignal): Promise<void>;
  /** The size of the archive; undefined when there is none. */
  size(place: ArchivePlace, signal: AbortSignal): Promise<number | undefined>;
  remove(place: ArchivePlace, signal: AbortSignal): Promise<void>;
  /** The addresses that write these parts for `validForSeconds`. Asks the storage nothing. */
  sign(
    place: ArchivePlace,
    uploadId: string,
    parts: { readonly first: number; readonly count: number },
    validForSeconds: number,
  ): Promise<{ readonly number: number; readonly url: Secret }[]>;
  /** The addresses that read these ranges of the archive, and nothing else of it. */
  signRanges(
    place: ArchivePlace,
    ranges: readonly ArchiveRange[],
    validForSeconds: number,
  ): Promise<{ readonly number: number; readonly url: Secret }[]>;
}

export interface BackedUpEnvironment {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}
/** The path of a database, as the API names it. */
export interface BackedUpDatabase extends BackedUpEnvironment {
  readonly databaseId: string;
}
/** The path of a volume of an application, as the API names it. */
export interface BackedUpVolume extends BackedUpEnvironment {
  readonly volumeId: string;
}
/** An organization, one of its environments, or one database or volume there. */
export type BackupScope = Pick<BackedUpDatabase, 'organizationId'> &
  Partial<BackedUpDatabase & BackedUpVolume>;
/** One database, or one volume. */
export type BackupOwner = { readonly databaseId: string } | { readonly volumeId: string };
/** What a step of a backup writes; what it leaves out stays as it was. */
export type BackupChange = Partial<
  Pick<
    Backup,
    | 'state'
    | 'failure'
    | 'attempt'
    | 'objectKey'
    | 'cancelledAt'
    | 'retryAt'
    | 'operationId'
    | 'actionId'
    | 'uploadId'
    | 'partSizeBytes'
    | 'sizeBytes'
    | 'sha256'
    | 'parts'
    | 'tables'
    | 'endedAt'
    | 'deletedAt'
  >
>;
/**
 * Where backups are listed: one database or volume, or a whole environment, of one kind or of both.
 * `deleted` keeps those that deleted databases or volumes left, which the others would otherwise push
 * out of any list that stops somewhere.
 */
export type BackupPlace = BackedUpEnvironment & {
  readonly databaseId?: string;
  readonly volumeId?: string;
  readonly subject?: Backup['subject'] | undefined;
  readonly deleted?: boolean;
};
export const BACKUP_STORE = Symbol('BackupStore');
/** Every method runs inside `runTenant` for the organization. */
export interface BackupStore {
  /** Records a backup with the random bytes of its first line, which the store encrypts. */
  insert(backup: Backup, secret: Secret): Promise<void>;
  /** The backup, which nobody else changes until the transaction ends. */
  lock(id: string): Promise<Backup | undefined>;
  byId(id: string): Promise<Backup | undefined>;
  /**
   * One of the organization, of that environment, or of that database or volume of its own. A
   * removed one is not found.
   */
  find(place: BackupScope, id: string): Promise<Backup | undefined>;
  /** The latest backups of a place, the last one first. */
  list(place: BackupPlace, limit: number): Promise<Backup[]>;
  /** Whether a backup of it has not ended. */
  underway(owner: BackupOwner): Promise<boolean>;
  /** Whether a backup to the target, or a restore or a test that reads from it, has not ended. */
  usesTarget(targetId: string): Promise<boolean>;
  /**
   * The good backups of a schedule beyond the `keep` latest ones, whose archives Shipkeep removes:
   * none of a target whose bucket does, nor of one that is gone.
   */
  beyond(scheduleId: string, keep: number, limit: number): Promise<Backup[]>;
  /** The size of the last archive made of it. */
  lastSize(owner: BackupOwner): Promise<number | undefined>;
  /** The backup whose copy is that very action, and who runs it. */
  byAction(actionId: string): Promise<Backup | undefined>;
  change(id: string, change: BackupChange, now: Date): Promise<void>;
  /** The random bytes, decrypted, in hexadecimal. */
  secret(backup: Pick<Backup, 'id' | 'organizationId'>): Promise<Secret>;
}

export type RestoreChange = Partial<
  Pick<
    Restore,
    | 'state'
    | 'failure'
    | 'applications'
    | 'soiled'
    | 'actionId'
    | 'previousAllocationId'
    | 'previousVolumeId'
    | 'resumes'
    | 'previousStopped'
    | 'servedAt'
    | 'endedAt'
  >
>;
export const RESTORE_STORE = Symbol('RestoreStore');
/** The restores of backups. Every method runs inside `runTenant` for the organization. */
export interface RestoreStore {
  insert(restore: Restore): Promise<void>;
  /** The restore whose data that very action brings, while it does. */
  byAction(actionId: string): Promise<Restore | undefined>;
  byId(id: string): Promise<Restore | undefined>;
  /** Those a deployment of an application makes. */
  ofDeployment(deploymentId: string): Promise<Restore[]>;
  /** The latest ones of an application, the last one first. */
  ofApplication(applicationId: string, limit: number): Promise<Restore[]>;
  /** Whether a restore or a test of the backup has not ended: nothing removes it meanwhile. */
  reads(backupId: string): Promise<boolean>;
  change(id: string, change: RestoreChange, now: Date): Promise<void>;
}

export const RESTORE_TEST_STORE = Symbol('RestoreTestStore');
/** The restore tests of backups. Every method runs inside `runTenant` for the organization. */
export interface RestoreTestStore {
  insert(test: RestoreTest): Promise<void>;
  /** The test of a backup, which nobody else changes until the transaction ends. */
  lock(backupId: string): Promise<RestoreTest | undefined>;
  /** Those of these backups. */
  of(backupIds: readonly string[]): Promise<Map<string, RestoreTest>>;
  /** The last one of a database, cleared or not. */
  last(databaseId: string): Promise<(RestoreTest & LastTest) | undefined>;
  /** The test that reads its backup with that very action, while it does. */
  byAction(actionId: string): Promise<RestoreTest | undefined>;
  change(
    backupId: string,
    change: Partial<
      Pick<RestoreTest, 'state' | 'reason' | 'foundTables' | 'actionId' | 'endedAt' | 'clearedAt'>
    >,
    now: Date,
  ): Promise<void>;
  /** The backups whose test may have left something on that server. */
  leftOn(nodeId: string): Promise<string[]>;
  /** What the volume of a database held when its server last measured it; null before. */
  usedBytes(databaseId: string): Promise<number | null>;
}

export const BACKUP_SCHEDULE_STORE = Symbol('BackupScheduleStore');
/** The schedules of databases and volumes, one each. Every method runs inside `runTenant`. */
export interface BackupScheduleStore {
  find(id: string): Promise<BackupSchedule | undefined>;
  /** The schedule, which nobody else changes until the transaction ends. */
  lock(id: string): Promise<BackupSchedule | undefined>;
  of(owner: BackupOwner): Promise<BackupSchedule | undefined>;
  insert(schedule: BackupSchedule): Promise<void>;
  change(
    id: string,
    change: Partial<
      Pick<
        BackupSchedule,
        | 'cron'
        | 'keep'
        | 'pause'
        | 'restoreTestsSince'
        | 'setAt'
        | 'lastRunAt'
        | 'skippedAt'
        | 'skipReason'
      >
    >,
  ): Promise<void>;
  remove(id: string): Promise<void>;
  /** How many the organization has. */
  count(organizationId: string): Promise<number>;
}

export const BACKUP_SCHEDULER = Symbol('BackupScheduler');
/** Runs a schedule at its times, from the transaction that sets it to the one that removes it. */
export interface BackupScheduler {
  start(schedule: Pick<BackupSchedule, 'id' | 'organizationId' | 'cron'>): Promise<void>;
  stop(id: string): Promise<void>;
}

export const BACKUP_WAKER = Symbol('BackupWaker');
/** Runs a backup, with the transaction that asks for it. */
export interface BackupWaker {
  wake(organizationId: string, backupId: string): Promise<void>;
  /** Runs its restore test: the one it has, or the one it may be due. */
  wakeTest(organizationId: string, backupId: string): Promise<void>;
}

export const BACKUP_ACTIONS = Symbol('BackupActions');
export type BackupActions = Pick<AgentActions, 'enqueue' | 'expireOverdue' | 'cancel'>;

export const BACKUP_KEY_GENERATOR = Symbol('BackupKeyGenerator');
export type BackupKeyGenerator = () => Promise<BackupKeyPair>;

export const BACKUP_TRANSACTION = Symbol('BackupTransaction');
export interface BackupTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}
