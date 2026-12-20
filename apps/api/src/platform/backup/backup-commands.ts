// The commands of `node backup.js` (ADR 0026), a program apart from the control plane: it loads
// neither the application nor its settings, opens no database connection and listens on nothing.
// deploy/control-plane/backup.sh runs them with `pg_dump` and `pg_restore` from the PostgreSQL
// container, through pipes, so that no plaintext dump is written to disk.

import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  ARCHIVE_NAME,
  BackupRefusal,
  backupKeyFor,
  createArchive,
  drain,
  isOutdated,
  migrations,
  newIdentity,
  openArchive,
  readBackupKey,
  readKek,
  replaceKek,
  splitIdentity,
  writeBackupKey,
} from './instance-backup';
import { check, discard, download, list, s3Settings, upload } from './s3-transfer';

export const BACKUP_USAGE = [
  'Usage, through deploy/control-plane/backup.sh, which pipes the database through these commands:',
  '  node backup.js keygen',
  '  node backup.js create NAME',
  '  node backup.js verify NAME',
  '  node backup.js restore-database NAME',
  '  node backup.js restore-key --replace-this-installation NAME',
  'and, in the container that reaches the S3 storage and never sees the key:',
  '  node backup.js upload NAME | download NAME | discard NAME | list | check',
].join('\n');

/** A command that cannot be read. Its message is the usage, never what was typed. */
export class BackupUsageError extends Error {
  constructor() {
    super(BACKUP_USAGE);
    this.name = 'BackupUsageError';
  }
}

/** Reads the arguments after `node backup.js`. The list is closed. */
export function parseBackupCommand(argv: readonly string[]): BackupCommand {
  const [action, ...rest] = argv;
  if (rest.length === 0) {
    if (action === 'keygen') return { action: 'backup-keygen' };
    if (action === 'list') return { action: 'backup-list' };
    if (action === 'check') return { action: 'backup-check' };
  }
  // Replacing the key-encryption key is destructive: it is said in full (CLAUDE.md rule 7).
  const [flag, archive] = rest;
  if (
    action === 'restore-key' &&
    rest.length === 2 &&
    flag === '--replace-this-installation' &&
    archive &&
    ARCHIVE_NAME.test(archive)
  )
    return { action: 'backup-restore-key', name: archive };
  const [name] = rest;
  if (rest.length === 1 && name && ARCHIVE_NAME.test(name)) {
    // The archive's name: what create binds into it, and what a restore asks for (#439).
    if (action === 'create') return { action: 'backup-create', name };
    if (action === 'verify') return { action: 'backup-verify', name };
    if (action === 'restore-database') return { action: 'backup-restore-database', name };
    if (action === 'upload') return { action: 'backup-upload', name };
    if (action === 'download') return { action: 'backup-download', name };
    if (action === 'discard') return { action: 'backup-discard', name };
  }
  throw new BackupUsageError();
}

export type BackupCommand =
  | { readonly action: 'backup-keygen' }
  | {
      readonly action:
        | 'backup-create'
        | 'backup-verify'
        | 'backup-restore-database'
        | 'backup-restore-key'
        | 'backup-upload'
        | 'backup-download'
        | 'backup-discard';
      readonly name: string;
    }
  | { readonly action: 'backup-list' }
  | { readonly action: 'backup-check' };

export interface BackupIo {
  readonly stdin: Readable & { isTTY?: boolean };
  readonly stdout: Writable & { isTTY?: boolean };
  readonly stderr: Writable;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: Date;
}

/** Where the image keeps its migrations; a test points elsewhere. */
const MIGRATIONS = 'prisma/migrations';

/** Said at every backup to an X25519 key, which still works (#749). */
const OUTDATED_KEY =
  'The backup key of this server is of an older kind, which a future quantum computer could open. Replace it with ./backup.sh keygen NEW_FILE, then keep the earlier identity for as long as you keep the archives made until now: they open with it only.\n';

export async function runBackup(command: BackupCommand, io: BackupIo): Promise<void> {
  switch (command.action) {
    case 'backup-keygen': {
      // The identity reads every backup: it goes to a file, never to a terminal.
      binaryOut(io, 'Write the identity to a file: backup keygen > backup-identity.txt');
      const { identity, recipient } = await newIdentity();
      // The identity is written out first: the server never backs up to one nobody was given.
      await write(
        io.stdout,
        `# Shipkeep instance backups. Keep this file off the server.\n# public key: ${recipient}\n${identity}\n`,
      );
      await writeBackupKey(backupKeyFile(io), await backupKeyFor(identity));
      await write(
        io.stderr,
        'Backups of this server are now encrypted to the public key written in that file. Whoever holds the identity can read every backup and every secret in it: keep it off this server.\n',
      );
      return;
    }
    case 'backup-create': {
      binaryIn(io, 'Standard input is the database dump: backup.sh create runs pg_dump into it.');
      binaryOut(io, 'Write the archive to a file: backup.sh create does.');
      // The manifest names the migration the dumped database is at, which a restore checks the
      // restored database against (#568). It can be older than this image's newest: the backup
      // an upgrade takes runs from the new image before its migrations (INSTALL.md, Upgrade).
      const migration = io.env['SHIPKEEP_DATABASE_MIGRATION'];
      if (!migration)
        throw new BackupRefusal(
          'The migration the database is at was not given: back up with ./backup.sh create, once the control plane has started.',
        );
      const key = await readBackupKey(backupKeyFile(io));
      if (isOutdated(key)) await write(io.stderr, OUTDATED_KEY);
      const archive = await createArchive({
        key,
        kek: await readKek(kekFile(io)),
        migration,
        now: io.now,
        name: command.name,
        dump: Readable.toWeb(io.stdin) as ReadableStream<Uint8Array>,
      });
      await pipeline(
        Readable.fromWeb(archive as Parameters<typeof Readable.fromWeb>[0]),
        io.stdout,
      );
      return;
    }
    case 'backup-verify': {
      binaryIn(
        io,
        'Standard input is the identity file, then the archive: backup.sh restore sends them.',
      );
      // The whole archive: its manifest and name, then every chunk to its end. backup.sh restore
      // runs this before it changes anything, so that a refused archive leaves everything running.
      const opened = await open(io, command.name);
      await drain(opened.dump);
      // A version 1 archive cannot show its name: open() said so, with its creation time.
      if (opened.manifest.version !== 1)
        await write(
          io.stderr,
          `The archive is ${command.name}, created at ${opened.manifest.createdAt}.\n`,
        );
      // What the restore checks the restored database against and records in it (#568, #579),
      // from the manifest the archive's tag authenticated: one field per line.
      await write(
        io.stdout,
        `version=${String(opened.manifest.version)}\ncreated_at=${opened.manifest.createdAt}\nmigration=${opened.manifest.migration}\n`,
      );
      return;
    }
    case 'backup-restore-database': {
      binaryIn(
        io,
        'Standard input is the identity file, then the archive: backup.sh restore sends them.',
      );
      binaryOut(
        io,
        'Standard output is the database dump for pg_restore: backup.sh restore reads it.',
      );
      const opened = await open(io, command.name);
      await pipeline(
        Readable.fromWeb(opened.dump as Parameters<typeof Readable.fromWeb>[0]),
        io.stdout,
      );
      return;
    }
    case 'backup-upload': {
      binaryIn(io, 'Standard input is the archive: backup.sh create --s3 sends it.');
      await upload(s3Settings(io.env), command.name, io.stdin);
      await write(io.stderr, `Uploaded ${command.name}.\n`);
      return;
    }
    case 'backup-download': {
      binaryOut(io, 'Write the archive to a file: backup.sh restore s3:NAME does.');
      await download(s3Settings(io.env), command.name, io.stdout);
      return;
    }
    case 'backup-discard': {
      await discard(s3Settings(io.env), command.name);
      return;
    }
    case 'backup-list': {
      const archives = await list(s3Settings(io.env));
      await write(
        io.stdout,
        archives.map((a) => `${a.at}  ${String(a.bytes).padStart(12)}  ${a.name}\n`).join(''),
      );
      return;
    }
    case 'backup-check': {
      const settings = s3Settings(io.env);
      await check(settings);
      await write(
        io.stderr,
        `The S3 destination works: an object was written then deleted under ${settings.bucket}/${settings.prefix}.\n`,
      );
      return;
    }
    case 'backup-restore-key': {
      binaryIn(
        io,
        'Standard input is the identity file, then the archive: backup.sh restore sends them.',
      );
      const opened = await open(io, command.name);
      // The key changes only for an archive age has authenticated to its end.
      await drain(opened.dump);
      // The restored installation backs up to the identity it was restored with.
      await writeBackupKey(backupKeyFile(io), await backupKeyFor(opened.identity));
      await replaceKek(kekFile(io), opened.kek, io.now);
      await write(
        io.stderr,
        `Key-encryption key restored from the backup of ${opened.manifest.createdAt}; the one it replaced is kept beside it. Backups are encrypted to this identity again.\n`,
      );
      return;
    }
  }
}

async function open(io: BackupIo, name: string) {
  const { identity, archive } = await splitIdentity(
    Readable.toWeb(io.stdin) as ReadableStream<Uint8Array>,
  );
  const opened = await openArchive({
    identity,
    archive,
    name,
    migrations: await migrations(io.env['SHIPKEEP_MIGRATIONS_DIR'] ?? MIGRATIONS),
  });
  // An archive made before archive names cannot say that it is the one asked for (#439).
  if (opened.manifest.version === 1)
    await write(
      io.stderr,
      `This archive was made before backups recorded their name, so it cannot show that it is ${name}. It was created at ${opened.manifest.createdAt}: check that this is the backup you meant.\n`,
    );
  return { ...opened, identity };
}

function kekFile(io: BackupIo): string {
  const path = io.env['SHIPKEEP_KEK_FILE'];
  if (!path) throw new BackupRefusal('SHIPKEEP_KEK_FILE is not set.');
  return path;
}

function backupKeyFile(io: BackupIo): string {
  const path = io.env['SHIPKEEP_BACKUP_KEY_FILE'];
  if (!path) throw new BackupRefusal('SHIPKEEP_BACKUP_KEY_FILE is not set.');
  return path;
}

/** Binary data never goes to or comes from a terminal. */
function binaryIn(io: BackupIo, why: string): void {
  if (io.stdin.isTTY) throw new BackupRefusal(why);
}

function binaryOut(io: BackupIo, why: string): void {
  if (io.stdout.isTTY) throw new BackupRefusal(why);
}

function write(stream: Writable, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
