import { InvalidInputError } from '@shipkeep/domain';

import type { DatabaseBackup } from '../../backups/domain/backup';
import type { Restore } from '../../backups/domain/restore';

import { type DatabaseRequest, type NewDatabase, newDatabase } from './database';

/**
 * The database a backup is restored into: that of the backup, its image taken from the catalogue,
 * with what the person chose instead. Its major is the backup's or a later one, since an engine does
 * not read what a later one wrote.
 */
export function databaseToRestore(
  backup: Pick<DatabaseBackup, 'engine' | 'major' | 'cpuMillis' | 'memoryBytes' | 'diskBytes'>,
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
  return database;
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

/** What the volume of a restore in place is called while it does not serve. */
export function restoredVolume({ id, createdAt }: Pick<Restore, 'id' | 'createdAt'>): string {
  return setAside('restored', createdAt, id.slice(-12));
}
