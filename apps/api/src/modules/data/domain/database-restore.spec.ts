import type { Backup } from '../../backups/domain/backup';

import { databaseToRestore, setAside } from './database-restore';

const GiB = 2 ** 30;
const backup = {
  engine: 'postgresql',
  major: '17',
  cpuMillis: 2000,
  memoryBytes: 2 * GiB,
  diskBytes: 20 * GiB,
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
      ...backup,
      image: expect.stringMatching(/^postgres:17\./) as string,
    });
    expect(
      databaseToRestore(backup, { name: 'orders-copy', major: '18', memoryBytes: GiB }),
    ).toMatchObject({ major: '18', memoryBytes: GiB, cpuMillis: 2000, diskBytes: 20 * GiB });
    expect(code(() => databaseToRestore(backup, { name: 'orders-copy', diskBytes: 1 }))).toBe(
      'invalid_database_size',
    );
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

  it('names a volume it sets aside by its date, and twice on one day apart', () => {
    const at = new Date('2026-12-19T23:59:00Z');
    expect(setAside('data', at, 3)).toBe('data-20261219-3');
    expect(setAside('data', at, 4)).not.toBe(setAside('data', at, 3));
  });
});
