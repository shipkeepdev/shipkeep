import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ENGINES } from './engine-catalogue';

const root = join(__dirname, '..', '..', '..', '..', '..', '..');
const images = ENGINES.flatMap((engine) => engine.versions.map((version) => version.image));

describe('the engine catalogue (ADR 0038, section 2)', () => {
  it('offers PostgreSQL, newest major first, and names its license', () => {
    expect(
      ENGINES.map(({ id, name, license, versions }) => ({
        id,
        name,
        license,
        majors: versions.map((version) => version.major),
      })),
    ).toEqual([
      {
        id: 'postgresql',
        name: 'PostgreSQL',
        license: 'PostgreSQL License',
        majors: ['18', '17', '16'],
      },
    ]);
  });

  it('pins each major to one image of it, by tag and digest', () => {
    for (const { versions } of ENGINES)
      for (const { major, image } of versions)
        // One Debian release for all: another C library may sort text another way, and an index
        // built under the first is then wrong.
        expect(image).toMatch(
          new RegExp(`^postgres:${major}\\.[0-9]+-trixie@sha256:[0-9a-f]{64}$`),
        );
    expect(new Set(images).size).toBe(images.length);
  });

  it('is written so that Renovate finds every image', () => {
    const { customManagers, packageRules } = JSON.parse(
      readFileSync(join(root, 'renovate.json'), 'utf8'),
    ) as {
      customManagers: { managerFilePatterns: string[]; matchStrings: string[] }[];
      packageRules: { matchFileNames?: string[]; matchUpdateTypes?: string[]; enabled?: boolean }[];
    };
    const file = 'apps/api/src/modules/data/domain/engine-catalogue.ts';
    const manager = customManagers.find(({ managerFilePatterns }) =>
      managerFilePatterns.some((pattern) => new RegExp(pattern.slice(1, -1)).test(file)),
    );
    const source = readFileSync(join(root, file), 'utf8');
    const found = (manager?.matchStrings ?? []).flatMap((pattern) =>
      [...source.matchAll(new RegExp(pattern, 'g'))].map(
        ({ groups }) =>
          `${String(groups?.['depName'])}:${String(groups?.['currentValue'])}@${String(groups?.['currentDigest'])}`,
      ),
    );
    expect(found).toEqual(images);
    // A major is never replaced by the next one: the data directory's format changes.
    expect(
      packageRules.some(
        (rule) =>
          rule.matchFileNames?.includes(file) &&
          rule.matchUpdateTypes?.includes('major') &&
          rule.enabled === false,
      ),
    ).toBe(true);
  });
});
