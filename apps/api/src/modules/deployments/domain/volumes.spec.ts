import type { ShipkeepConfig } from '@shipkeep/config-schema';

import {
  addedVolumeBytes,
  claimVolumes,
  declaredSizes,
  dockerVolumeName,
  fullest,
  lateFirst,
  namedVolumes,
  releaseVolumes,
  type StoredVolume,
  volumesRefusal,
  withRestored,
} from './volumes';

const GIB = 2 ** 30;
const NOW = new Date('2026-12-19T12:00:00Z');
const APP = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const config = (...names: string[]): ShipkeepConfig => ({
  version: 1,
  name: 'files',
  build: { type: 'image', image: 'nginx' },
  run: { port: 80 },
  volumes: names.map((name) => ({ name, path: `/srv/${name}/` })),
});
const stored = (name: string, overrides: Partial<StoredVolume> = {}): StoredVolume => ({
  id: `id-${name}`,
  name,
  dockerName: dockerVolumeName(APP, name),
  sizeBytes: 5 * GIB,
  usedBytes: null,
  measuredAt: null,
  nodeId: 'n1',
  serverName: 'edge-1',
  serverRemoved: false,
  detachedAt: null,
  removal: null,
  madeAt: new Date(0),
  ...overrides,
});

describe('volumes of a release (ADR 0038)', () => {
  it('names a volume in Docker after the application and the entry, as the agent accepts it', () => {
    expect(dockerVolumeName(APP, 'uploads')).toBe('sk-vol-0123456789ab-uploads');
    // The longest name the configuration accepts.
    expect(dockerVolumeName(APP, `a${'b'.repeat(39)}`)).toMatch(/^sk-[a-z0-9-]{1,60}$/);
  });

  it('declares 5 GiB for a volume without a size, and asks only for the room it adds', () => {
    const sized = (...volumes: { name: string; size?: string }[]): ShipkeepConfig => ({
      ...config(),
      volumes: volumes.map((volume) => ({ path: `/srv/${volume.name}`, ...volume })),
    });
    expect([...declaredSizes(sized({ name: 'a' }, { name: 'b', size: '64Mi' }))]).toEqual([
      ['a', 5 * GIB],
      ['b', 64 * 2 ** 20],
    ]);
    const added = (size: string, volume?: StoredVolume) =>
      addedVolumeBytes(sized({ name: 'a', size }), volume ? [volume] : []);
    // A new one needs all of it; one that exists, what it was not promised yet.
    expect(added('5Gi')).toBe(5 * GIB);
    expect(added('5Gi', stored('a'))).toBe(0);
    expect(added('8Gi', stored('a', { usedBytes: GIB }))).toBe(3 * GIB);
    expect(added('2Gi', stored('a'))).toBe(0);
    // Past its size, what it holds is on the disk already: only the rest is asked for.
    expect(added('8Gi', stored('a', { usedBytes: 7 * GIB }))).toBe(GIB);
    expect(added('6Gi', stored('a', { usedBytes: 7 * GIB }))).toBe(0);
  });

  it('mounts a volume only once it is attached on the server of the release', () => {
    const mounted = (volume: StoredVolume | undefined, nodeId: string | undefined = 'n1') =>
      releaseVolumes(config('uploads'), volume ? [volume] : [], nodeId)[0]?.dockerName;
    expect(releaseVolumes(config('uploads'), [stored('uploads')], 'n1')).toEqual([
      {
        name: 'uploads',
        path: '/srv/uploads',
        dockerName: 'sk-vol-0123456789ab-uploads',
        made: true,
      },
    ]);
    expect(mounted(undefined)).toBeNull();
    expect(mounted(stored('uploads', { detachedAt: new Date(0) }))).toBeNull();
    expect(mounted(stored('uploads'), 'n2')).toBeNull();
    expect(releaseVolumes(config(), [stored('uploads')], 'n1')).toEqual([]);
  });

  it('says a volume must exist only once its server said it made it', () => {
    const made = (volume?: StoredVolume, nodeId = 'n1') =>
      releaseVolumes(config('uploads'), volume ? [volume] : [], nodeId)[0]?.made;
    expect(made(stored('uploads'))).toBe(true);
    expect(made(stored('uploads', { madeAt: null }))).toBe(false);
    // Not recorded at all: new, or forgotten by a backup older than it. Its data is then found.
    expect(made()).toBe(false);
  });

  it('creates the entries seen for the first time and attaches again those that came back', () => {
    const back = stored('uploads', { detachedAt: new Date(0) });
    const known = [back, stored('cache'), stored('old', { nodeId: 'n2' })];
    expect(claimVolumes(config('uploads', 'cache', 'logs'), known, 'n1', NOW)).toEqual({
      create: ['logs'],
      attach: [back],
    });
    expect(namedVolumes(config('uploads', 'logs'), known)).toEqual([back]);
    // The data of `uploads` is elsewhere: starting here would start without it.
    expect(() => claimVolumes(config('uploads'), [back], 'n2', NOW)).toThrow(
      expect.objectContaining({ code: 'volumes_not_there' }),
    );
  });

  it('takes no volume whose data is being deleted, and takes it again when that failed', () => {
    const asked = (state: 'running' | 'failed') =>
      stored('uploads', {
        detachedAt: new Date(0),
        removal: {
          askedAt: new Date(0),
          deadline: new Date(NOW.getTime() + 60_000),
          state,
          error: null,
        },
      });
    expect(() => claimVolumes(config('uploads'), [asked('running')], 'n1', NOW)).toThrow(
      expect.objectContaining({ code: 'volume_being_removed' }),
    );
    expect(claimVolumes(config('cache'), [asked('running')], 'n1', NOW).create).toEqual(['cache']);
    const back = asked('failed');
    expect(claimVolumes(config('uploads'), [back], 'n1', NOW).attach).toEqual([back]);
  });

  describe('why an application with volumes was placed nowhere', () => {
    const explain = (why: string) => `<${why}>`;

    it('says nothing while no volume exists', () => {
      expect(volumesRefusal([], { 'edge-1': 'cpu' }, explain)).toBeUndefined();
    });

    it('names the server that holds the volumes and what it lacks', () => {
      const why = (rejection: Parameters<typeof explain>[0]) =>
        volumesRefusal(
          [stored('uploads'), stored('cache')],
          { 'edge-1': rejection as 'cpu', 'edge-2': 'volume' },
          explain,
        );
      expect(why('memory')).toBe(
        'The volumes of this application are on edge-1, so it runs only there, and that server cannot take it now: not enough free memory.',
      );
      expect(why('not_ready')).toContain('cannot take it now: it is not ready.');
      expect(why('surge')).toContain('cannot take it now: <surge>.');
      expect(volumesRefusal([stored('uploads')], {}, explain)).toContain(
        'cannot take it now: it runs no application.',
      );
    });

    it('says that the data went with a removed server, or is on several', () => {
      const removed = stored('cache', { nodeId: 'n2', serverName: 'edge-2', serverRemoved: true });
      expect(
        volumesRefusal([stored('uploads'), removed], { 'edge-1': 'volumes_split' }, explain),
      ).toMatch(/^The data of this application is on a server that was removed\./);
      const elsewhere = { ...removed, serverRemoved: false };
      const split = volumesRefusal(
        [stored('uploads'), elsewhere],
        { 'edge-1': 'volumes_split', 'edge-2': 'volumes_split' },
        explain,
      );
      expect(split).toMatch(/^The volumes of this application are on different servers,/);
      // A deployment keeps at most 512 characters of its error.
      expect(split?.length).toBeLessThan(512);
    });
  });
});

describe('fullest', () => {
  const volume = (name: string, usedBytes: number | null, detachedAt: Date | null = null) => ({
    id: name,
    name,
    sizeBytes: 100,
    usedBytes,
    detachedAt,
  });
  const names = (volumes: readonly { name: string }[]) => volumes.map(({ name }) => name);
  const volumes = [
    volume('logs', 10),
    volume('new', null),
    volume('mail', 80),
    volume('cache', 10),
    volume('files', 130),
    volume('old', 200, new Date()),
  ];

  it('puts the fullest first and those never measured last, names deciding a tie', () => {
    expect(names(fullest(volumes))).toEqual(['old', 'files', 'mail', 'cache', 'logs', 'new']);
  });

  it('keeps only those to warn about: from 80 % of their size, and mounted by something', () => {
    expect(names(fullest(volumes, 'high'))).toEqual(['files', 'mail']);
  });
});

describe('lateFirst', () => {
  const days = (n: number) => new Date(+NOW - n * 24 * 3_600_000);
  const volume = (name: string, lastSucceededAt: Date | null, daily: boolean) => ({
    id: name,
    name,
    backup: {
      lastSucceededAt,
      underway: false,
      schedule: daily
        ? {
            cron: '0 3 * * *',
            keep: 14,
            setAt: days(30),
            skippedAt: null,
            skipReason: null,
            retention: null,
          }
        : null,
    },
  });

  it('puts the late ones first, then the one backed up the longest ago', () => {
    const volumes = [
      volume('today', days(0.2), true),
      volume('weeks-ago', days(40), false),
      volume('none', null, false),
      volume('late', days(3), true),
      volume('never-came', null, true),
    ];
    expect(lateFirst(volumes, NOW).map(({ name }) => name)).toEqual([
      'never-came',
      'late',
      'none',
      'weeks-ago',
      'today',
    ]);
  });
});

describe('the volumes of a deployment that restores some (ADR 0038, section 7)', () => {
  const restored = { restoreId: 'r1', name: 'uploads', volumeId: 'v9', restored: false };
  const all = [
    stored('uploads', { id: 'v1' }),
    stored('cache', { id: 'v2' }),
    stored('uploads-restored-abcdef', { id: 'v9', nodeId: 'n2', madeAt: null }),
  ];

  it('have the new one under the name of the one it replaces, for that deployment alone', () => {
    expect(withRestored(all, [])).toEqual(all);
    const seen = withRestored(all, [restored]);
    expect(seen.map(({ id, name }) => [id, name])).toEqual([
      ['v2', 'cache'],
      ['v9', 'uploads'],
    ]);
    const [volume] = releaseVolumes(config('uploads'), seen, 'n2', [restored]);
    expect(volume).toMatchObject({ made: false, restoreId: 'r1', dockerName: seen[1].dockerName });
    const [filled] = releaseVolumes(config('uploads'), seen, 'n2', [
      { ...restored, restored: true },
    ]);
    expect(filled).not.toHaveProperty('restoreId');
  });
});
