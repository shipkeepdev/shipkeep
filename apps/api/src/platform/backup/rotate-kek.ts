// The rotation of the key-encryption key (SPEC section 9): every data key is encrypted again under
// a new one, and nothing they encrypt is touched. `./backup.sh rotate-key` runs it while the
// control plane is stopped, through `node rotate-key.js`.
//
// It can be cut short anywhere. The new key is on disk, whole, before any data key is encrypted
// under it; they all change in one transaction; only then does it take the place of the other. In
// between, the control plane opens its data keys with whichever of the two does
// (`EnvelopeService`), and running the rotation again finishes it.

import { link, open, rename, rm } from 'node:fs/promises';

import type { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import {
  generateKey,
  keysEqual,
  opensDataKey,
  unwrapDataKey,
  wrapDataKey,
} from '../crypto/envelope';
import { KEK_VERSION, loadKek, nextKekPath } from '../crypto/kek';

import { exists, syncDirectory } from './instance-backup';

/** A rotation that changed nothing, in words meant for the operator. */
export class KeyRotationRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyRotationRefusal';
  }
}

export interface KeyRotation {
  /** The version of the key the data keys are encrypted under now. */
  readonly version: number;
  readonly dataKeys: number;
  /** The data keys had changed already: an earlier rotation was cut short after that. */
  readonly finished: boolean;
  /** Where the key it replaces is kept. */
  readonly kept: string;
}

interface DataKeyRow {
  id: string;
  scope: string;
  wrapped_key: Buffer;
  kek_version: number;
}

export async function rotateKek(path: string, database: Client, now: Date): Promise<KeyRotation> {
  const current = (await loadKek(path)).expose();
  const nextPath = nextKekPath(path);
  const left = await exists(nextPath);
  // One that an earlier rotation left and that cannot be read is never replaced: data keys may be
  // under it alone.
  const next = left ? (await loadKek(nextPath)).expose() : await writeNextKek(nextPath);
  const done = await rewrapDataKeys(database, current, next, now).catch(async (error: unknown) => {
    // Refused before anything was written: no data key is under the key this run made, which goes.
    // After any other error, the transaction may have ended either way: it stays for the next run.
    if (error instanceof KeyRotationRefusal && !left) await rm(nextPath, { force: true });
    throw error;
  });
  const kept = `${path}.before-rotation-${now
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14)}`;
  // As in a restore: the path holds one whole key at every moment.
  await link(path, kept);
  await rename(nextPath, path);
  await syncDirectory(path);
  return { ...done, kept };
}

/** A new key, which has its name only once it is whole and on disk. */
async function writeNextKek(path: string): Promise<Buffer> {
  const key = generateKey();
  const temporary = `${path}.writing`;
  await rm(temporary, { force: true });
  const file = await open(temporary, 'wx', 0o400);
  try {
    await file.writeFile(key);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  await syncDirectory(path);
  return key;
}

async function rewrapDataKeys(
  database: Client,
  current: Buffer,
  next: Buffer,
  now: Date,
): Promise<Omit<KeyRotation, 'kept'>> {
  await database.query('BEGIN');
  try {
    // Nobody adds a data key meanwhile: one that waits is refused after, since it is under the key
    // that is replaced (`PrismaDataKeyStore.insert`).
    await database.query('LOCK TABLE data_encryption_keys IN EXCLUSIVE MODE');
    const { rows } = await database.query<DataKeyRow>(
      'SELECT id, scope, wrapped_key, kek_version FROM data_encryption_keys ORDER BY scope',
    );
    const before = rows[0]?.kek_version ?? KEK_VERSION;
    if (rows.length && rows.every((row) => opensDataKey(next, stored(row)))) {
      await database.query('ROLLBACK');
      return { version: before, dataKeys: rows.length, finished: true };
    }
    const unreadable = rows.filter(
      (row) => row.kek_version !== before || !opensDataKey(current, stored(row)),
    );
    if (unreadable.length)
      throw new KeyRotationRefusal(
        `The key-encryption key of this server does not open ${String(unreadable.length)} of the ${String(rows.length)} data keys of the database: nothing was changed. Put back the key they were encrypted under, or restore a backup, which holds both.`,
      );
    // Without a data key, there is nothing to tell the two keys apart: the version starts as ever.
    const version = rows.length ? before + 1 : KEK_VERSION;
    for (const row of rows) {
      const key = unwrapDataKey(current, row.wrapped_key, row.scope, before);
      const wrapped = wrapDataKey(next, key, row.scope, version);
      if (!keysEqual(unwrapDataKey(next, wrapped, row.scope, version), key))
        throw new KeyRotationRefusal('A data key did not open again: nothing was changed.');
      await database.query(
        'UPDATE data_encryption_keys SET wrapped_key = $2, kek_version = $3 WHERE id = $1',
        [row.id, wrapped, version],
      );
    }
    await database.query(
      `INSERT INTO audit_events (id, actor_kind, action, target_type, target_id, metadata, created_at)
       VALUES ($1, 'operator', 'encryption_key.rotated', 'encryption_key', $2, $3, $4)`,
      [uuidv7(), `v${String(version)}`, { version, dataKeys: rows.length }, now],
    );
    await database.query('COMMIT');
    return { version, dataKeys: rows.length, finished: false };
  } catch (error: unknown) {
    // The connection may be what failed: what matters is the first error.
    await database.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

function stored(row: DataKeyRow) {
  return { scope: row.scope, wrappedKey: row.wrapped_key, kekVersion: row.kek_version };
}
