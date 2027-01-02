import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { AppConfig } from '../config/app-config';

import { DATA_KEY_STORE, type DataKeyStore, type StoredDataKey } from './data-key-store';
import { EncryptionKeyError } from './encryption-key-error';
import {
  decrypt,
  DecryptionError,
  encrypt,
  generateKey,
  opensDataKey,
  unwrapDataKey,
  ValueDecryptionError,
  wrapDataKey,
} from './envelope';
import { KEK_VERSION, loadKek, nextKekPath } from './kek';

/**
 * Envelope encryption service (SPEC section 9). One data-encryption key (DEK) per scope, wrapped
 * by the key-encryption key (KEK) loaded from disk at startup. Callers pass the scope (for
 * example `environment:<id>`) and a purpose string that becomes associated data, so a ciphertext
 * only decrypts in the place it was written for.
 */
@Injectable()
export class EnvelopeService implements OnModuleInit {
  private readonly logger = new Logger(EnvelopeService.name);
  private kek: Secret<Buffer> | undefined;
  /** The version the data keys are wrapped under, which the KEK's file does not say. */
  private kekVersion = KEK_VERSION;
  /** The KEK opens none of the database's data keys: one added under it would be lost. */
  private mismatch = false;
  private readonly dekCache = new Map<string, Secret<Buffer>>();

  constructor(
    private readonly config: AppConfig,
    @Inject(DATA_KEY_STORE) private readonly store: DataKeyStore,
  ) {}

  async onModuleInit(): Promise<void> {
    const path = this.config.get('SHIPKEEP_KEK_FILE');
    this.kek = await loadKek(path);
    const stored = await this.store.latest();
    if (stored) {
      this.kekVersion = stored.kekVersion;
      if (!opensDataKey(this.kek.expose(), stored)) await this.finishedByRotation(path, stored);
    }
    this.logger.log({ kekVersion: this.kekVersion }, 'key-encryption key loaded');
  }

  /**
   * A rotation that was cut short leaves the data keys under the key that had yet to take its place
   * (`rotate-kek.ts`). Without one, the file is not the database's: what needs a secret fails, and
   * no data key is added until the right file is back.
   */
  private async finishedByRotation(path: string, stored: StoredDataKey): Promise<void> {
    const next = await loadKek(nextKekPath(path)).catch(() => undefined);
    if (!next || !opensDataKey(next.expose(), stored)) {
      this.mismatch = true;
      this.logger.error('the key-encryption key does not open the data keys of this database');
      return;
    }
    this.kek = next;
    this.logger.warn(
      'a rotation of the key-encryption key was cut short: finish it with ./backup.sh rotate-key',
    );
  }

  /** Encrypts plaintext for a scope and purpose. */
  async encryptFor(scope: string, purpose: string, plaintext: Buffer): Promise<Buffer> {
    const dek = await this.dataKey(scope);
    return encrypt(dek.expose(), plaintext, aad(scope, purpose));
  }

  /**
   * Decrypts a blob written by `encryptFor` with the same scope and purpose. A blob that does not
   * decrypt throws `ValueDecryptionError`; a data key that cannot be read or unwrapped throws
   * whatever stopped it, so that a caller can tell a bad value from a store that is down.
   */
  async decryptFor(scope: string, purpose: string, blob: Buffer): Promise<Buffer> {
    const dek = await this.dataKey(scope);
    try {
      return decrypt(dek.expose(), blob, aad(scope, purpose));
    } catch (error: unknown) {
      if (!(error instanceof DecryptionError)) throw error;
      throw new ValueDecryptionError(error.message.replace(/^decryption failed: /, ''));
    }
  }

  /** The scopes that start with `prefix` and have a data key, in order, after `after`. */
  scopes(prefix: string, after: string | undefined, limit: number): Promise<string[]> {
    return this.store.scopes(prefix, after, limit);
  }

  private async dataKey(scope: string): Promise<Secret<Buffer>> {
    const cached = this.dekCache.get(scope);
    if (cached) return cached;

    const kek = this.requireKek();
    let stored = await this.store.find(scope);
    if (!stored) {
      if (this.mismatch) throw EncryptionKeyError.mismatch();
      const fresh = generateKey();
      try {
        await this.store.insert({
          id: uuidv7(),
          scope,
          wrappedKey: wrapDataKey(kek, fresh, scope, this.kekVersion),
          kekVersion: this.kekVersion,
        });
      } catch (error: unknown) {
        // Another instance may have created the key first: read it back before giving up.
        stored = await this.store.find(scope);
        if (!stored) throw error;
      }
      stored ??= await this.store.find(scope);
      if (!stored) throw new Error(`data key for ${scope} vanished after insert`);
    }
    if (stored.kekVersion !== this.kekVersion) throw EncryptionKeyError.replaced();
    const dek = new Secret(unwrapDataKey(kek, stored.wrappedKey, scope, stored.kekVersion));
    this.dekCache.set(scope, dek);
    return dek;
  }

  private requireKek(): Buffer {
    if (!this.kek) throw new Error('key-encryption key not loaded yet');
    return this.kek.expose();
  }
}

function aad(scope: string, purpose: string): string {
  return `shipkeep:data:${scope}:${purpose}`;
}
