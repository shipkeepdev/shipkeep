// Instance backup (ADR 0026, #231): the control plane's database and its key-encryption key in one
// archive, encrypted with age to a public key, so that creating a backup does not need the identity
// and only whoever holds it, kept off this server, can read one.
//
// The archive is an age file. Its plaintext is a manifest line (JSON), then a `pg_dump --format=
// custom` stream. age authenticates every chunk and the end of the stream, so a changed or cut
// archive is refused, not restored in part.
//
// age does not say who wrote an archive: anyone with the public key can encrypt to it. So the
// manifest also carries a tag, an HMAC under a key derived from the identity, which `keygen` leaves
// on the server. An archive is restored only when its tag matches the identity it is opened with,
// before a byte of it reaches pg_restore. age binds every chunk to the same file key, so whoever
// wrote the manifest wrote the rest.
//
// The tag also covers the archive's name (version 2, #439): a valid archive of the same server put
// under another one's name, in a bucket or a folder someone else can write, is refused, not
// restored in its place. Archives of version 1 have no name: they are still restored, with a
// warning.
//
// Version 3 (#568) has the fields of version 2, but its migration is the one the dumped database is
// at, which backup.sh restore checks the restored database against. Versions 1 and 2 named the
// newest migration of the image that made them, which the backup an upgrade takes runs before its
// migrations: their database can be behind it. The version is tagged, so one cannot pass for another.

import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { access, link, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

import { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } from 'age-encryption';
import { z } from 'zod';

import { nextKekPath } from '../crypto/kek';

export const BACKUP_FORMAT = 'shipkeep-instance-backup';
const BACKUP_VERSION = 3;
const KEK_BYTES = 32;
/** What `pg_dump --format=custom` starts with. */
const DUMP_MAGIC = new TextEncoder().encode('PGDMP');
const MAX_MANIFEST_BYTES = 64 * 1024;
/** The identity part of what `restore` reads before the archive: a key file, with comments. */
const MAX_IDENTITY_BYTES = 8 * 1024;
const AGE_HEADER = new TextEncoder().encode('age-encryption.org/v1\n');
/** A Prisma migration directory: a UTC timestamp, then a name. */
const MIGRATION = /^\d{14}_[a-z0-9_]{1,100}$/;
/**
 * The two kinds of age key pairs (Bech32). `keygen` makes the hybrid one, ML-KEM-768 with X25519: an
 * archive is kept for years, often in someone else's bucket, and what is copied today must stay
 * closed to a quantum computer later (#749). X25519 is what `keygen` made until 0.1.0-beta.3: a
 * server that has such a key still backs up to it, and its archives are still restored.
 */
const HYBRID_RECIPIENT = /^age1pq1[02-9ac-hj-np-z]{1952}$/;
const X25519_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;
const isRecipient = (text: string) => HYBRID_RECIPIENT.test(text) || X25519_RECIPIENT.test(text);
const IDENTITY = /^AGE-SECRET-KEY-(?:PQ-)?1[02-9AC-HJ-NP-Z]{58}$/;
const AUTHENTICATION_BYTES = 32;
const AUTHENTICATION_INFO = 'shipkeep-instance-backup/1 authentication';
/** An archive's name: what `backup.sh` names a file or an object, and what its manifest binds. */
export const ARCHIVE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.age$/;

/** A refusal, in words meant for the person who runs the command. It never holds a secret. */
export class BackupRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupRefusal';
  }
}

const manifestFields = {
  format: z.literal(BACKUP_FORMAT),
  createdAt: z.iso.datetime(),
  migration: z.string().regex(MIGRATION),
  kek: z.base64(),
  /** HMAC-SHA256 of the other fields under the backup key: who wrote the archive. */
  authentication: z.base64(),
};
/** The name it was created under, from version 2. */
const named = { ...manifestFields, name: z.string().regex(ARCHIVE_NAME) };
const manifestSchema = z.discriminatedUnion('version', [
  z.object({ ...manifestFields, version: z.literal(1) }).strict(),
  z.object({ ...named, version: z.literal(2) }).strict(),
  z.object({ ...named, version: z.literal(BACKUP_VERSION) }).strict(),
]);

/** What the archive says about itself; the key-encryption key is in it. */
export type BackupManifest = z.infer<typeof manifestSchema>;

/**
 * What the server keeps to make backups (`backup keygen`, in the keys volume): the public key they
 * are encrypted to, and the key their manifest is authenticated with. Both come from the identity;
 * neither gives it back.
 */
export interface BackupKey {
  readonly recipient: string;
  readonly authentication: Uint8Array;
}

const backupKeySchema = z
  .object({ recipient: z.string().refine(isRecipient), authentication: z.base64() })
  .strict();

/** A new identity, for `backup keygen`, and the public key that backups are encrypted to. */
export async function newIdentity(): Promise<{ identity: string; recipient: string }> {
  const identity = await generateHybridIdentity();
  return { identity, recipient: await identityToRecipient(identity) };
}

/** Whether a backup key is of the kind `keygen` no longer makes, which is to be replaced (#749). */
export function isOutdated(key: BackupKey): boolean {
  return X25519_RECIPIENT.test(key.recipient);
}

/** The backup key of an identity: what `keygen` leaves on the server, and a restore checks. */
export async function backupKeyFor(identity: string): Promise<BackupKey> {
  if (!IDENTITY.test(identity))
    throw new BackupRefusal(
      'The identity is not an age secret key (AGE-SECRET-KEY-PQ-1… or AGE-SECRET-KEY-1…).',
    );
  return {
    recipient: await identityToRecipient(identity),
    authentication: new Uint8Array(
      hkdfSync('sha256', identity, new Uint8Array(0), AUTHENTICATION_INFO, AUTHENTICATION_BYTES),
    ),
  };
}

/** The server's backup key, which `backup keygen` writes. */
export async function readBackupKey(path: string): Promise<BackupKey> {
  const text = await readFile(path, 'utf8').catch(() => {
    throw new BackupRefusal('This server has no backup key: create one with ./backup.sh keygen.');
  });
  let parsed: z.infer<typeof backupKeySchema>;
  try {
    parsed = backupKeySchema.parse(JSON.parse(text));
  } catch {
    throw new BackupRefusal(
      'The backup key of this server cannot be read: run ./backup.sh keygen.',
    );
  }
  const authentication = new Uint8Array(Buffer.from(parsed.authentication, 'base64'));
  if (authentication.length !== AUTHENTICATION_BYTES)
    throw new BackupRefusal(
      'The backup key of this server cannot be read: run ./backup.sh keygen.',
    );
  return { recipient: parsed.recipient, authentication };
}

/** Writes the server's backup key, read-only for its owner, in place of the one before. */
export async function writeBackupKey(path: string, key: BackupKey): Promise<void> {
  const text = `${JSON.stringify({
    recipient: key.recipient,
    authentication: Buffer.from(key.authentication).toString('base64'),
  })}\n`;
  await writeInPlace(path, new TextEncoder().encode(text));
}

/** The migrations this image carries, newest last. */
export async function migrations(directory: string): Promise<string[]> {
  const names = (await readdir(directory)).filter((name) => MIGRATION.test(name)).sort();
  if (!names.length) throw new BackupRefusal('This image carries no database migration.');
  return names;
}

/** The key-encryption key: exactly 32 bytes, as `ensure-kek.mjs` writes it. */
export async function readKek(path: string): Promise<Uint8Array> {
  // Until a rotation is finished, which of the two keys opens the database is not known here: an
  // archive with the wrong one could not be restored.
  if (await exists(nextKekPath(path)))
    throw new BackupRefusal(
      'A rotation of the key-encryption key was cut short: finish it with ./backup.sh rotate-key, then back up.',
    );
  const bytes = await readFile(path).catch(() => {
    throw new BackupRefusal('The key-encryption key cannot be read: SHIPKEEP_KEK_FILE.');
  });
  if (bytes.length !== KEK_BYTES)
    throw new BackupRefusal('The key-encryption key is not the 32 bytes the control plane writes.');
  return new Uint8Array(bytes);
}

/**
 * The archive of a database dump and the key-encryption key, encrypted to `recipient`. `dump` is
 * `pg_dump --format=custom`; anything else is refused before a byte is written.
 */
export async function createArchive(input: {
  readonly key: BackupKey;
  readonly kek: Uint8Array;
  readonly migration: string;
  readonly now: Date;
  /** The name the archive is written under, which its manifest binds. */
  readonly name: string;
  readonly dump: ReadableStream<Uint8Array>;
}): Promise<ReadableStream<Uint8Array>> {
  if (!isRecipient(input.key.recipient) || input.key.authentication.length !== AUTHENTICATION_BYTES)
    throw new BackupRefusal(
      'The backup key of this server cannot be read: run ./backup.sh keygen.',
    );
  if (input.kek.length !== KEK_BYTES || !MIGRATION.test(input.migration))
    throw new BackupRefusal('The backup cannot be described: key or migration missing.');
  if (!ARCHIVE_NAME.test(input.name))
    throw new BackupRefusal(
      'Name the archive with letters, digits, dots, dashes and underscores, ending in .age.',
    );
  const fields = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: input.now.toISOString(),
    migration: input.migration,
    kek: Buffer.from(input.kek).toString('base64'),
    name: input.name,
  } as const;
  const manifest: BackupManifest = {
    ...fields,
    authentication: tag(input.key.authentication, fields),
  };
  const head = new TextEncoder().encode(`${JSON.stringify(manifest)}\n`);
  const encrypter = new Encrypter();
  encrypter.addRecipient(input.key.recipient);
  return encrypter.encrypt(ReadableStream.from(concat(head, checkedDump(input.dump))));
}

/**
 * Opens the archive asked for as `name` with `identity`. The manifest is checked before anything
 * else is read: its format, its tag, which only the server that holds this identity's backup key
 * can write, the name it was created under, and a migration this image carries, since a backup is
 * restored by the same version of Shipkeep or a later one. `dump` is the rest, authenticated chunk
 * by chunk as it is read: a changed or cut archive makes it fail.
 */
export async function openArchive(input: {
  readonly identity: string;
  readonly archive: ReadableStream<Uint8Array>;
  readonly name: string;
  readonly migrations: readonly string[];
}): Promise<{ manifest: BackupManifest; kek: Uint8Array; dump: ReadableStream<Uint8Array> }> {
  const key = await backupKeyFor(input.identity);
  const decrypter = new Decrypter();
  decrypter.addIdentity(input.identity);
  let plaintext: ReadableStream<Uint8Array>;
  try {
    plaintext = await decrypter.decrypt(input.archive);
  } catch {
    throw new BackupRefusal(
      'This archive cannot be opened with this identity, or is not a Shipkeep backup.',
    );
  }
  const reader = plaintext.getReader();
  const { line, rest } = await readLine(reader, MAX_MANIFEST_BYTES);
  let manifest: BackupManifest;
  try {
    manifest = manifestSchema.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)),
    );
  } catch {
    throw new BackupRefusal('This archive is not a Shipkeep instance backup of a known version.');
  }
  const expected = Buffer.from(tag(key.authentication, manifest), 'base64');
  const found = Buffer.from(manifest.authentication, 'base64');
  if (expected.length !== found.length || !timingSafeEqual(expected, found))
    throw new BackupRefusal(
      'This archive was not made by a server that backs up to this identity: it is not restored.',
    );
  // Another archive of this server, put under the name asked for, is not restored in its place.
  if (manifest.version !== 1 && manifest.name !== input.name)
    throw new BackupRefusal(
      `This archive was created as ${manifest.name}, not ${input.name}: it is not restored. Restore it under its own name, if it is the one you meant.`,
    );
  if (!input.migrations.includes(manifest.migration))
    throw new BackupRefusal(
      `This backup comes from a newer version of Shipkeep (database migration ${manifest.migration}): restore it with that version or a later one.`,
    );
  const kek = new Uint8Array(Buffer.from(manifest.kek, 'base64'));
  if (kek.length !== KEK_BYTES)
    throw new BackupRefusal('The key-encryption key in this backup is not 32 bytes.');
  return {
    manifest,
    kek,
    dump: ReadableStream.from(checkedDump(ReadableStream.from(concat(rest, remaining(reader))))),
  };
}

/**
 * Splits what `restore` reads: an identity file (comments and blank lines allowed, one secret
 * key), then the archive, which starts with the age header line.
 */
export async function splitIdentity(
  input: ReadableStream<Uint8Array>,
): Promise<{ identity: string; archive: ReadableStream<Uint8Array> }> {
  const reader = input.getReader();
  let buffered: Uint8Array = new Uint8Array(0);
  for (;;) {
    const at = indexOf(buffered, AGE_HEADER);
    if (at >= 0) {
      const identity = identityLine(buffered.subarray(0, at));
      return {
        identity,
        archive: ReadableStream.from(concat(buffered.subarray(at), remaining(reader))),
      };
    }
    if (buffered.length > MAX_IDENTITY_BYTES + AGE_HEADER.length)
      throw new BackupRefusal(
        'Standard input does not start with an age identity file followed by the archive.',
      );
    const { done, value } = await reader.read();
    if (done)
      throw new BackupRefusal(
        'Standard input does not start with an age identity file followed by the archive.',
      );
    buffered = join(buffered, value);
  }
}

/** Reads the whole stream, so that age authenticates every chunk up to its end. */
export async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) return;
  }
}

/**
 * Replaces the key-encryption key with `kek`, read-only for its owner, as `ensure-kek.mjs` writes
 * it. The key it replaces is kept next to it, named for the moment, and the new one is renamed into
 * place only once it is on disk. Whichever step fails, the path holds one whole key. The key of a
 * rotation that was cut short is kept the same way: the database that the restore set aside may be
 * under it alone.
 */
export async function replaceKek(path: string, kek: Uint8Array, now: Date): Promise<void> {
  if (kek.length !== KEK_BYTES) throw new BackupRefusal('A key-encryption key is 32 bytes.');
  const temporary = `${path}.restoring`;
  await rm(temporary, { force: true });
  const file = await open(temporary, 'wx', 0o400);
  try {
    await file.writeFile(kek);
    await file.sync();
  } finally {
    await file.close();
  }
  const suffix = `before-restore-${now
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14)}`;
  const kept = `${path}.${suffix}`;
  try {
    // The key it replaces gets a second name, and stays under its own. The rename then puts the
    // restored key in its place in one step: the path holds one key or the other, never neither.
    try {
      await link(path, kept);
    } catch (error: unknown) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    await rename(temporary, path);
  } catch (error: unknown) {
    // No copy of the restored key is left beside the one in use.
    await rm(temporary, { force: true });
    throw error;
  }
  // Under another name, no backup and no rotation takes it for a key of the restored database.
  const next = nextKekPath(path);
  if (await exists(next)) await rename(next, `${next}.${suffix}`);
  await syncDirectory(path);
}

/**
 * The manifest's tag: an HMAC of its fields, one per line, in a fixed order. The version is one of
 * them, so a name cannot be taken off a newer manifest to pass it as version 1, nor a version 3
 * manifest passed as version 2.
 */
function tag(
  key: Uint8Array,
  fields:
    | { format: string; version: 1; createdAt: string; migration: string; kek: string }
    | {
        format: string;
        version: 2 | typeof BACKUP_VERSION;
        createdAt: string;
        migration: string;
        kek: string;
        name: string;
      },
): string {
  const lines = [
    fields.format,
    String(fields.version),
    fields.createdAt,
    fields.migration,
    fields.kek,
  ];
  if (fields.version !== 1) lines.push(fields.name);
  return createHmac('sha256', key).update(lines.join('\n')).digest('base64');
}

/** Writes `bytes` read-only for its owner under `path`, replacing it only once they are on disk. */
async function writeInPlace(path: string, bytes: Uint8Array): Promise<void> {
  const temporary = `${path}.writing`;
  await rm(temporary, { force: true });
  const file = await open(temporary, 'wx', 0o400);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  await syncDirectory(path);
}

export async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Puts on disk what the directory of `path` now names. */
export async function syncDirectory(path: string): Promise<void> {
  const directory = await open(dirname(path), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function identityLine(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new BackupRefusal('The identity file is not text.');
  }
  const keys = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  const key = keys.length === 1 ? keys[0] : undefined;
  if (key === undefined || !IDENTITY.test(key))
    throw new BackupRefusal('The identity file must hold one age secret key (AGE-SECRET-KEY-1…).');
  return key;
}

/** Fails the stream unless it starts as a custom-format pg_dump archive. */
async function* checkedDump(dump: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = dump.getReader();
  let head: Uint8Array = new Uint8Array(0);
  while (head.length < DUMP_MAGIC.length) {
    const { done, value } = await read(reader);
    if (done) throw new BackupRefusal('The database dump is empty or cut short.');
    head = join(head, value);
  }
  if (!DUMP_MAGIC.every((byte, index) => head[index] === byte))
    throw new BackupRefusal('The database dump is not a pg_dump archive in custom format.');
  yield head;
  yield* remaining(reader);
}

async function* concat(
  first: Uint8Array,
  rest: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  if (first.length) yield first;
  yield* rest;
}

async function* remaining(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  for (;;) {
    const { done, value } = await read(reader);
    if (done) return;
    yield value;
  }
}

/** A read whose failure (age refusing a chunk) says what it means. */
async function read(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
  try {
    return await reader.read();
  } catch (error: unknown) {
    if (error instanceof BackupRefusal) throw error;
    throw new BackupRefusal('The archive is damaged or was changed: nothing more is read from it.');
  }
}

async function readLine(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  max: number,
): Promise<{ line: Uint8Array; rest: Uint8Array }> {
  let buffered: Uint8Array = new Uint8Array(0);
  for (;;) {
    const end = buffered.indexOf(0x0a);
    if (end >= 0) return { line: buffered.subarray(0, end), rest: buffered.subarray(end + 1) };
    if (buffered.length > max)
      throw new BackupRefusal('This archive is not a Shipkeep instance backup of a known version.');
    const { done, value } = await read(reader);
    if (done)
      throw new BackupRefusal('This archive is not a Shipkeep instance backup of a known version.');
    buffered = join(buffered, value);
  }
}

function join(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}
