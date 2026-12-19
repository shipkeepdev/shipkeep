import { ENGINES } from './engine-catalogue';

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
});
