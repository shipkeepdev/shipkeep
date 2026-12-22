import { InvalidInputError } from '@shipkeep/domain';

import type { DatabaseBackup } from '../../backups/domain/backup';
import type { Restore } from '../../backups/domain/restore';

import { type DatabaseRequest, type NewDatabase, newDatabase, VOLUME_NAME } from './database';
import { engineRuntime } from './engine-runtime';

/**
 * The database a backup is restored into: that of the backup, its image taken from the catalogue,
 * with what the person chose instead. Its major is the backup's or a later one, since an engine does
 * not read what a later one wrote; for MongoDB, the backup's alone.
 */
export function databaseToRestore(
  backup: Pick<
    DatabaseBackup,
    'engine' | 'major' | 'cpuMillis' | 'memoryBytes' | 'diskBytes' | 'sizeBytes'
  >,
  request: Omit<DatabaseRequest, 'engine'>,
): NewDatabase {
  const { engine, major } = backup;
  const database = newDatabase({
    name: request.name,
    engine,
    major: request.major ?? major,
    cpuMillis: request.cpuMillis ?? backup.cpuMillis,
    memoryBytes: request.memoryBytes ?? backup.memoryBytes,
    diskBytes: request.diskBytes ?? backup.diskBytes,
  });
  if (olderMajor(database.major, major))
    throw new InvalidInputError(
      'backup_major_newer',
      `This backup comes from version ${major}, which version ${database.major} may not read: choose version ${major} or a later one.`,
    );
  if (engineRuntime(engine).restoresSameMajor && database.major !== major)
    throw new InvalidInputError(
      'backup_major_differs',
      `A backup of this engine only comes back in the version that made it: choose version ${major}.`,
    );
  const needed = restoreRoomBytes(engine, backup.sizeBytes ?? 0);
  if (database.diskBytes < needed)
    throw new InvalidInputError(
      'invalid_database_size',
      `This backup is written twice while it is restored: diskBytes is at least ${String(needed)}.`,
    );
  return database;
}

/** What the agent asks to find free before such a restore (SPEC 3.3), nothing where it asks for none. */
export function restoreRoomBytes(engine: string, sizeBytes: number): number {
  return engineRuntime(engine).restoresFromFile ? 2 * sizeBytes + 64 * 2 ** 20 : 0;
}

function olderMajor(major: string, than: string): boolean {
  const [a, b] = [major, than].map((text) => text.split('.').map(Number));
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** What a volume that a restore set aside is called: with its date, never twice for a database. */
export function setAside(name: string, at: Date, suffix: number | string): string {
  return `${name}-${at.toISOString().slice(0, 10).replaceAll('-', '')}-${String(suffix)}`;
}

/**
 * What the data volume of a database that a restore set aside is called: its database's name, then
 * the date. Two databases of an environment each set theirs aside the same day, and the list of
 * volumes nothing uses names them apart. Cut to the 63 characters a volume name may have.
 */
export function setAsideData(database: string, at: Date, suffix: number | string): string {
  const tail = setAside(VOLUME_NAME, at, suffix);
  return `${database.slice(0, Math.max(1, 63 - tail.length - 1))}-${tail}`;
}

/** What the volume of a restore in place is called while it does not serve. */
export function restoredVolume({ id, createdAt }: Pick<Restore, 'id' | 'createdAt'>): string {
  return setAside('restored', createdAt, id.slice(-12));
}
