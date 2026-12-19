import type { Backup } from './backup';
import { archiveRanges, assertRestorable } from './restore';

const MiB = 2 ** 20;
const good = {
  state: 'succeeded',
  targetId: 'target',
  sizeBytes: 40 * MiB + 1,
  sha256: 'b'.repeat(64),
  partSizeBytes: 16 * MiB,
} as const satisfies Partial<Backup>;

describe('a restore (ADR 0038, section 7)', () => {
  it('reads an archive in the parts it was sent in, each one once, and nothing past its end', () => {
    expect(archiveRanges(good, 1, 3)).toEqual([
      { number: 1, first: 0, last: 16 * MiB - 1 },
      { number: 2, first: 16 * MiB, last: 32 * MiB - 1 },
      { number: 3, first: 32 * MiB, last: 40 * MiB },
    ]);
    expect(archiveRanges(good, 3, 1)).toHaveLength(1);
    expect(archiveRanges(good, 3, 2)).toBeUndefined();
    expect(archiveRanges(good, 4, 1)).toBeUndefined();
    expect(archiveRanges({ ...good, sizeBytes: 32 * MiB }, 2, 1)).toEqual([
      { number: 2, first: 16 * MiB, last: 32 * MiB - 1 },
    ]);
    expect(archiveRanges({ ...good, sizeBytes: null }, 1, 1)).toBeUndefined();
  });

  it('starts from a backup that succeeded and whose target is still there', () => {
    const code = (changes: Partial<Backup>) => {
      try {
        assertRestorable({ ...good, ...changes });
        return 'accepted';
      } catch (error: unknown) {
        return (error as { code: string }).code;
      }
    };
    expect(code({})).toBe('accepted');
    for (const state of ['starting', 'copying', 'completing', 'waiting', 'failed'] as const)
      expect(code({ state })).toBe('backup_not_succeeded');
    expect(code({ targetId: null })).toBe('backup_target_removed');
  });
});
