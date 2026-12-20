import { DEFAULT_VOLUME } from './volume-view.spec-helpers';
import { volumeTitle, volumeUse, volumeWarning } from './volume-view';

const GIB = 2 ** 30;

describe('what a volume holds (ADR 0038, section 9)', () => {
  it('shows it against its size, in color from 80 % of it', () => {
    expect(volumeUse(DEFAULT_VOLUME)).toEqual({
      t: '{used} of {size}',
      values: { used: { bytes: 3.4 * 2 ** 30 }, size: { bytes: 5 * 2 ** 30 } },
    });
    expect(volumeUse({ ...DEFAULT_VOLUME, usage: 'high' }).color).toBe('oklch(0.80 0.12 80)');
    expect(volumeUse({ ...DEFAULT_VOLUME, usage: 'over' }).color).toBe('oklch(0.68 0.17 25)');
    // Empty is not unknown.
    expect(volumeUse({ ...DEFAULT_VOLUME, usedBytes: 0 }).values?.['used']).toEqual({ bytes: 0 });
  });

  it('says that its server did not measure it yet, instead of showing it empty', () => {
    const fresh = { ...DEFAULT_VOLUME, usedBytes: null, measuredAt: null, usage: null };
    expect(volumeUse(fresh)).toEqual({
      t: '{size}, not measured yet',
      values: { size: { bytes: 5 * 2 ** 30 } },
      dim: true,
    });
    expect(volumeWarning(fresh)).toBeNull();
  });

  it('warns from 80 % of its size, and says what past it means for the server', () => {
    expect(volumeWarning(DEFAULT_VOLUME)).toBeNull();
    const high = { ...DEFAULT_VOLUME, usedBytes: 4.2 * GIB, usage: 'high' as const };
    expect(volumeWarning(high)).toMatchObject({
      values: {
        name: 'uploads',
        percent: 84,
        used: { bytes: 4.2 * 2 ** 30 },
        size: { bytes: 5 * 2 ** 30 },
      },
    });
    const over = { ...DEFAULT_VOLUME, usedBytes: 5 * GIB + 1, usage: 'over' as const };
    // Two sizes that read the same would say nothing: the difference does, a megabyte at least.
    expect(volumeWarning(over)).toMatchObject({
      t: expect.stringContaining('{server} takes nothing new') as string,
      values: {
        name: 'uploads',
        extra: { bytes: 2 ** 20 },
        size: { bytes: 5 * 2 ** 30 },
        server: 'edge-1',
      },
    });
  });

  it('is named after what it belongs to', () => {
    const [application, database] = [
      { id: 'a', name: 'shop' },
      { id: 'b', name: 'orders' },
    ];
    const title = (owner: object) =>
      volumeTitle({ name: 'data', application: null, database: null, ...owner });
    expect(title({ application })).toBe('shop · data');
    expect(title({ database })).toBe('orders · data');
    expect(title({})).toBe('data');
  });

  it('warns about none that nothing mounts: it does not grow, and closes no server', () => {
    const detachedAt = '2026-12-18T10:00:00Z';
    expect(
      volumeWarning({ ...DEFAULT_VOLUME, usedBytes: 6 * GIB, usage: 'over', detachedAt }),
    ).toBeNull();
  });
});
