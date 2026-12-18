import { ORG, OTHER_ORG, quotaWorld } from '../../../testing/memory-quotas';
import { UNLIMITED } from '../domain/quota';

import { LogVolume } from './log-volume';
import { QuotaLimits } from './quota-limits';

const at = (iso: string) => new Date(`2026-12-18T${iso}Z`);

function volume(logs: number | null, world = quotaWorld({ organization: { ...UNLIMITED, logs } })) {
  const limits = new QuotaLimits(world.settings, world.store, world.transaction);
  return {
    world,
    volume: new LogVolume(limits, world.store, world.transaction, world.events),
  };
}

describe('log volume per organization and UTC day', () => {
  it('admits batches below the volume, then drops them, audited once that day', async () => {
    const { world, volume: v } = volume(100_000);
    expect(await v.admit(ORG, 60_000, at('10:00:00.000'))).toBe(true);
    // Below the volume when charged: admitted, and may pass it by its own bytes.
    expect(await v.admit(ORG, 60_000, at('10:00:01.000'))).toBe(true);
    expect(await v.admit(ORG, 16_384, at('10:00:02.000'))).toBe(false);
    expect(await v.admit(ORG, 16_384, at('11:00:00.000'))).toBe(false);
    // Another organization is not affected.
    expect(await v.admit(OTHER_ORG, 16_384, at('11:00:00.000'))).toBe(true);
    expect(
      world.published.map((event) => [event.type, event.organizationId, event.payload]),
    ).toEqual([
      [
        'observability.log_volume_reached',
        ORG,
        { day: '2026-12-18', limit: 100_000, bytes: 120_000 },
      ],
    ]);
    expect(world.published[0]?.actor).toEqual({ kind: 'system' });
    // The log view marks the gap from then until the day ends.
    expect(await v.gap(ORG)).toEqual({
      from: at('10:00:02.000'),
      until: new Date('2026-12-19T00:00:00.000Z'),
    });
    expect(await v.gap(OTHER_ORG)).toBeUndefined();
  });

  it('writes its counts when flushed, and a restart goes on from them', async () => {
    const world = quotaWorld({ organization: { ...UNLIMITED, logs: 50_000 } });
    const first = volume(50_000, world).volume;
    await first.admit(ORG, 30_000, at('10:00:00.000'));
    expect(world.usage.get(ORG)?.logBytes ?? 0).toBe(0);
    await first.flush(at('10:01:00.000'));
    expect(world.usage.get(ORG)).toMatchObject({ logDay: '2026-12-18', logBytes: 30_000 });
    await first.admit(ORG, 10_000, at('10:01:30.000'));
    await first.onModuleDestroy();
    expect(world.usage.get(ORG)).toMatchObject({ logBytes: 40_000 });
    // A new process counts from what was written.
    const second = volume(50_000, world).volume;
    expect(await second.usedToday(ORG, at('10:02:00.000'))).toBe(40_000);
    expect(await second.admit(ORG, 20_000, at('10:02:00.000'))).toBe(true);
    expect(await second.admit(ORG, 1, at('10:02:01.000'))).toBe(false);
  });

  it('starts every UTC day again, the day before written first, and keeps a later day on a clock set back', async () => {
    const { world, volume: v } = volume(50_000);
    expect(await v.admit(ORG, 50_000, at('23:59:00.000'))).toBe(true);
    expect(await v.admit(ORG, 1, at('23:59:30.000'))).toBe(false);
    const tomorrow = new Date('2026-12-19T00:00:10.000Z');
    expect(await v.admit(ORG, 10_000, tomorrow)).toBe(true);
    expect(world.usage.get(ORG)).toMatchObject({ logDay: '2026-12-18', logBytes: 50_000 });
    // The clock goes back to yesterday: still today's count.
    expect(await v.admit(ORG, 10_000, at('23:59:59.000'))).toBe(true);
    expect(await v.usedToday(ORG, tomorrow)).toBe(20_000);
    await v.flush(tomorrow);
    expect(world.usage.get(ORG)).toMatchObject({ logDay: '2026-12-19', logBytes: 20_000 });
    // A day is announced again once it is reached.
    await v.admit(ORG, 50_000, new Date('2026-12-19T01:00:00.000Z'));
    expect(await v.admit(ORG, 1, new Date('2026-12-19T01:00:01.000Z'))).toBe(false);
    expect(world.published.map((event) => event.payload['day'])).toEqual([
      '2026-12-18',
      '2026-12-19',
    ]);
  });

  it('counts without a limit and drops nothing', async () => {
    const { world, volume: v } = volume(null);
    for (let i = 0; i < 10; i++) expect(await v.admit(ORG, 1 << 30, at('12:00:00.000'))).toBe(true);
    expect(await v.usedToday(ORG, at('12:00:00.000'))).toBe(10 * 2 ** 30);
    expect(world.published).toEqual([]);
  });

  it('keeps what it could not write, and announces again when the record failed', async () => {
    const { world, volume: v } = volume(10);
    await v.admit(ORG, 10, at('09:00:00.000'));
    world.setStoreDown(true);
    await v.flush(at('09:00:10.000'));
    // Dropped although the record of it failed; announced with the next drop.
    expect(await v.admit(ORG, 5, at('09:00:20.000'))).toBe(false);
    expect(world.published).toEqual([]);
    world.setStoreDown(false);
    await v.flush(at('09:00:30.000'));
    expect(world.usage.get(ORG)).toMatchObject({ logBytes: 10 });
    expect(await v.admit(ORG, 5, at('09:00:40.000'))).toBe(false);
    expect(world.published).toHaveLength(1);
  });

  it('writes a count with the first batch a minute after its last write', async () => {
    const { world, volume: v } = volume(null);
    await v.admit(ORG, 100, at('10:00:00.000'));
    await v.admit(ORG, 100, at('10:00:30.000'));
    expect(world.usage.get(ORG)).toBeUndefined();
    await v.admit(ORG, 100, at('10:01:00.000'));
    expect(world.usage.get(ORG)).toMatchObject({ logBytes: 300 });
    await v.admit(ORG, 100, at('10:01:30.000'));
    expect(world.usage.get(ORG)).toMatchObject({ logBytes: 300 });
    await v.onModuleDestroy();
    expect(world.usage.get(ORG)).toMatchObject({ logBytes: 400 });
  });
});
