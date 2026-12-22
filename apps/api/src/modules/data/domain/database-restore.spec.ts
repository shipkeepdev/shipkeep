import type { Backup } from '../../backups/domain/backup';

import { databaseToRestore, restoreRoomBytes, setAside, setAsideData } from './database-restore';

const GiB = 2 ** 30;
const backup = {
  engine: 'postgresql',
  major: '17',
  cpuMillis: 2000,
  memoryBytes: 2 * GiB,
  diskBytes: 20 * GiB,
  sizeBytes: 30 * GiB,
} satisfies Partial<Backup>;
const code = (work: () => unknown) => {
  try {
    work();
    return 'accepted';
  } catch (error: unknown) {
    return (error as { code: string }).code;
  }
};

describe('the database a backup is restored into (ADR 0038, section 7)', () => {
  it('is as the backed up one was, but for what the person chose', () => {
    expect(databaseToRestore(backup, { name: 'orders-copy' })).toEqual({
      name: 'orders-copy',
      engine: 'postgresql',
      major: '17',
      cpuMillis: 2000,
      memoryBytes: 2 * GiB,
      diskBytes: 20 * GiB,
      image: expect.stringMatching(/^postgres:17\./) as string,
    });
    expect(
      databaseToRestore(backup, { name: 'orders-copy', major: '18', memoryBytes: GiB }),
    ).toMatchObject({ major: '18', memoryBytes: GiB, cpuMillis: 2000, diskBytes: 20 * GiB });
    expect(code(() => databaseToRestore(backup, { name: 'orders-copy', diskBytes: 1 }))).toBe(
      'invalid_database_size',
    );
  });

  it('has the disk for a backup of Redis twice, which its server checks again', () => {
    const redis = { ...backup, engine: 'redis', major: '8.2', sizeBytes: 2 * GiB };
    const least = 4 * GiB + 64 * 2 ** 20;
    expect(restoreRoomBytes('redis', 2 * GiB)).toBe(least);
    expect(restoreRoomBytes('mysql', 2 * GiB)).toBe(0);
    const on = (diskBytes: number) =>
      code(() => databaseToRestore(redis, { name: 'cache-copy', diskBytes }));
    expect(on(least)).toBe('accepted');
    expect(on(least - 1)).toBe('invalid_database_size');
  });

  it('never has an older version than the backup', () => {
    const restore = (from: string, major?: string) =>
      code(() =>
        databaseToRestore(
          { ...backup, major: from },
          { name: 'orders-copy', ...(major === undefined ? {} : { major }) },
        ),
      );
    expect(restore('17', '16')).toBe('backup_major_newer');
    expect(restore('16', '18')).toBe('accepted');
    expect(restore('17', '17')).toBe('accepted');
    // One that is not offered any more: the person chooses among the later ones.
    expect(restore('15')).toBe('invalid_database_version');
    expect(restore('15', '16')).toBe('accepted');
  });

  it('has the very version of the backup for MongoDB, whose own tool supports no other', () => {
    const mongodb = { ...backup, engine: 'mongodb', memoryBytes: GiB, diskBytes: 5 * GiB };
    const restore = (from: string, major?: string) =>
      code(() =>
        databaseToRestore(
          { ...mongodb, major: from },
          { name: 'catalogue-copy', ...(major === undefined ? {} : { major }) },
        ),
      );
    expect(restore('8.0')).toBe('accepted');
    expect(restore('8.0', '8.0')).toBe('accepted');
    expect(restore('8.0', '9.0')).toBe('backup_major_differs');
    expect(restore('9.0', '8.0')).toBe('backup_major_newer');
  });

  it('names a volume it sets aside by its date, and twice on one day apart', () => {
    const at = new Date('2026-12-19T23:59:00Z');
    expect(setAside('data', at, 3)).toBe('data-20261219-3');
    expect(setAside('data', at, 4)).not.toBe(setAside('data', at, 3));
    // Two databases' set the same day never look alike, and the name keeps to 63 characters.
    expect(setAsideData('pg-db', at, 2)).toBe('pg-db-data-20261219-2');
    expect(setAsideData('mysql-db', at, 2)).not.toBe(setAsideData('pg-db', at, 2));
    const long = setAsideData('a'.repeat(40), at, 123456789);
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long.endsWith('-data-20261219-123456789')).toBe(true);
  });
});
