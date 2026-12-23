import { Logger } from '@nestjs/common';

import { ORG, OTHER_ORG, quotaWorld } from '../../../testing/memory-quotas';
import type { RegistryStorage } from '../../registries/application/ports';

import { RegistryUsage } from './registry-usage';

const APP = '018f0000-0000-7000-8000-0000000000c1';
const APP2 = '018f0000-0000-7000-8000-0000000000c2';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const NOW = new Date('2026-12-18T22:00:00.000Z');

/** A registry of repositories, their tags and the manifests they name. */
function registry(
  repositories: readonly string[],
  tags: Record<string, string[]>,
  manifests: Record<string, unknown>,
  options: { page?: number; failing?: string } = {},
) {
  const reads: string[] = [];
  const storage: RegistryStorage = {
    repositories: (last, limit) => {
      const sorted = [...repositories].sort();
      const from = last === undefined ? 0 : sorted.findIndex((name) => name > last);
      return Promise.resolve(
        from < 0 ? [] : sorted.slice(from, from + Math.min(limit, options.page ?? limit)),
      );
    },
    tags: (repository) =>
      repository === options.failing
        ? Promise.reject(new Error('registry detail'))
        : Promise.resolve(tags[repository] ?? []),
    deleteTag: () => Promise.reject(new Error('a measure deleted a tag')),
    keepTag: () => Promise.reject(new Error('a measure wrote a tag')),
    manifest: (repository, reference) => {
      reads.push(`${repository}@${reference}`);
      return Promise.resolve(manifests[`${repository}@${reference}`]);
    },
  };
  return { storage, reads };
}

const image = (config: string, ...layers: [string, number][]) => ({
  mediaType: 'application/vnd.oci.image.manifest.v1+json',
  config: { digest: digest(config), size: 1 },
  layers: layers.map(([c, size]) => ({ digest: digest(c), size })),
});

describe('RegistryUsage', () => {
  it("measures an organization's images, each blob once across tags and applications", async () => {
    const world = quotaWorld();
    const mine = `${ORG}/${APP}`;
    const mine2 = `${ORG}/${APP2}`;
    const { storage, reads } = registry(
      [mine, mine2, `${OTHER_ORG}/${APP}`, 'library/nginx', `${ORG}-x/${APP}`],
      { [mine]: ['1', '2'], [mine2]: ['1'], [`${OTHER_ORG}/${APP}`]: ['1'] },
      {
        // Release 2 shares its base layer with release 1.
        [`${mine}@1`]: image('a', ['b', 1000], ['c', 200]),
        [`${mine}@2`]: image('d', ['b', 1000], ['e', 300]),
        // A build pushed as an index, with its attestation.
        [`${mine2}@1`]: {
          mediaType: 'application/vnd.oci.image.index.v1+json',
          manifests: [
            { digest: digest('f'), size: 500 },
            { digest: digest('9'), size: 400 },
          ],
        },
        [`${mine2}@${digest('f')}`]: image('0', ['b', 1000], ['1', 50]),
        [`${mine2}@${digest('9')}`]: image('2', ['3', 7]),
        [`${OTHER_ORG}/${APP}@1`]: image('4', ['5', 99_999]),
      },
      { page: 2 },
    );
    const usage = new RegistryUsage(storage, world.store, world.transaction);
    // Configurations 1 byte each: a, d, 0, 2; layers b, c, e, 1, 3 counted once.
    expect(await usage.measure(ORG, () => NOW)).toBe(4 + 1000 + 200 + 300 + 50 + 7);
    expect(world.usage.get(ORG)).toMatchObject({ registryBytes: 1561, registryMeasuredAt: NOW });
    // Never another organization's repository.
    expect(reads.some((read) => read.startsWith(OTHER_ORG))).toBe(false);
    expect(world.usage.has(OTHER_ORG)).toBe(false);
  });

  it('measures an organization without images as none', async () => {
    const world = quotaWorld();
    const { storage } = registry([`${OTHER_ORG}/${APP}`], {}, {});
    const usage = new RegistryUsage(storage, world.store, world.transaction);
    expect(await usage.measure(ORG, () => NOW)).toBe(0);
    expect(world.usage.get(ORG)).toMatchObject({ registryBytes: 0 });
    await expect(usage.measure('../etc', () => NOW)).rejects.toThrow();
  });

  it('keeps the stored measure when the registry cannot be read', async () => {
    const world = quotaWorld();
    const mine = `${ORG}/${APP}`;
    const { storage } = registry([mine], { [mine]: ['1'] }, {}, { failing: mine });
    const usage = new RegistryUsage(storage, world.store, world.transaction);
    await expect(usage.measure(ORG, () => NOW)).rejects.toThrow();
    expect(world.usage.has(ORG)).toBe(false);
  });

  it('measures every organization in one pass of the daily run, skipping one that fails', async () => {
    const world = quotaWorld();
    const third = '018f0000-0000-7000-8000-0000000000a3';
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const { storage } = registry(
        [`${ORG}/${APP}`, `${ORG}/${APP2}`, `${OTHER_ORG}/${APP}`, `${third}/${APP}`, 'library/x'],
        { [`${ORG}/${APP}`]: ['1'], [`${ORG}/${APP2}`]: [], [`${third}/${APP}`]: ['1'] },
        {
          [`${ORG}/${APP}@1`]: image('a', ['b', 10]),
          [`${third}/${APP}@1`]: image('c', ['d', 20]),
        },
        { page: 1, failing: `${OTHER_ORG}/${APP}` },
      );
      world.usage.set(OTHER_ORG, {
        registryBytes: 77,
        registryMeasuredAt: null,
        logDay: null,
        logBytes: 0,
        logVolumeReachedAt: null,
      });
      const usage = new RegistryUsage(storage, world.store, world.transaction);
      expect(await usage.measureAll(() => NOW)).toEqual({ organizations: 2 });
      expect(world.usage.get(ORG)?.registryBytes).toBe(11);
      expect(world.usage.get(third)?.registryBytes).toBe(21);
      expect(world.usage.get(OTHER_ORG)?.registryBytes).toBe(77);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('registry detail');
    } finally {
      warn.mockRestore();
    }
  });
});
