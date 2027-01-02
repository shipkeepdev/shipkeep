/** Stored form of a data-encryption key. */
export interface StoredDataKey {
  readonly scope: string;
  readonly wrappedKey: Buffer;
  readonly kekVersion: number;
}

/**
 * Port for persisting wrapped DEKs. The control plane only reads and adds them: a rotation of the
 * KEK wraps them all again, in one transaction, while it is stopped (`rotate-kek.ts`).
 */
export interface DataKeyStore {
  find(scope: string): Promise<StoredDataKey | undefined>;
  /** One of the latest KEK version: every key is under the same one. Undefined when there is none. */
  latest(): Promise<StoredDataKey | undefined>;
  /**
   * Inserts the key. Must fail when the scope already exists so two writers never race, and when a
   * key is under a later KEK than this one: it would be lost once the old KEK is gone.
   */
  insert(key: StoredDataKey & { id: string }): Promise<void>;
  /** The scopes that start with `prefix`, in order, after `after`. */
  scopes(prefix: string, after: string | undefined, limit: number): Promise<string[]>;
}

export const DATA_KEY_STORE = Symbol('DataKeyStore');
