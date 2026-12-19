import type { Secret } from '@shipkeep/domain';

import type {
  BackupCredentials,
  BackupKeyPair,
  BackupLocation,
  BackupRetention,
  BackupTarget,
} from '../domain/backup-target';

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

export const BACKUP_KEY_GENERATOR = Symbol('BackupKeyGenerator');
export type BackupKeyGenerator = () => Promise<BackupKeyPair>;

export const BACKUP_TRANSACTION = Symbol('BackupTransaction');
export interface BackupTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}
