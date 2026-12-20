import type { Secret } from '@shipkeep/domain';

import type {
  BackupCredentials,
  BackupKeyPair,
  BackupLocation,
  BackupRetention,
  BackupTarget,
} from '../domain/backup-target';
import type { StorageFailure, StoredPart } from '../domain/backup-upload';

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
}

export const BACKUP_KEY_GENERATOR = Symbol('BackupKeyGenerator');
export type BackupKeyGenerator = () => Promise<BackupKeyPair>;

export const BACKUP_TRANSACTION = Symbol('BackupTransaction');
export interface BackupTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}
