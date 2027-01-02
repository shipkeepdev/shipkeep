// Replaces the key-encryption key (SPEC section 9), a program apart from main.js: it needs the key
// file to write and the database's administrator, and the control plane has neither.
// deploy/control-plane/backup.sh rotate-key runs it, while the control plane is stopped.
//
//   node rotate-key.js

import { Client } from 'pg';

import { KeyRotationRefusal, rotateKek } from './platform/backup/rotate-kek';
import { KekError } from './platform/crypto/kek';

async function rotate(): Promise<string> {
  const path = process.env['SHIPKEEP_KEK_FILE'];
  const connectionString = process.env['MIGRATION_DATABASE_URL'];
  if (process.argv.length > 2 || !path || !connectionString)
    throw new KeyRotationRefusal(
      'Run ./backup.sh rotate-key, which gives this program its settings.',
    );
  const database = new Client({
    connectionString,
    connectionTimeoutMillis: 15_000,
    statement_timeout: 60_000,
  });
  // A connection lost while nothing is asked of it: the next query says so.
  database.on('error', () => undefined);
  await database.connect();
  try {
    const { version, dataKeys, finished, kept } = await rotateKek(path, database, new Date());
    return [
      finished
        ? `The rotation that was cut short is finished: ${String(dataKeys)} data keys are encrypted under the new key-encryption key (version ${String(version)}).`
        : `${String(dataKeys)} data keys are encrypted under a new key-encryption key (version ${String(version)}).`,
      `The key it replaces is kept as ${kept}: it opens only copies of the database made before, other than the archives of backup.sh, which hold their own key.`,
    ].join('\n');
  } finally {
    await database.end().catch(() => undefined);
  }
}

rotate().then(
  (said) => process.stdout.write(`${said}\n`, () => process.exit(0)),
  (error: unknown) => {
    // A refusal says why in words meant for people; anything else may hold connection details.
    const message =
      error instanceof KeyRotationRefusal || error instanceof KekError
        ? error.message
        : 'The rotation did not finish, and can be run again.';
    process.stderr.write(`${message}\n`, () => process.exit(1));
  },
);
