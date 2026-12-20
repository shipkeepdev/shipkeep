import { ENGINES } from './engine-catalogue';

const images = ENGINES.flatMap((engine) => engine.versions.map((version) => version.image));

describe('the engine catalogue (ADR 0038, section 2)', () => {
  it('offers each engine, newest major first, with its license and its least memory', () => {
    expect(
      ENGINES.map(({ id, name, license, minMemoryBytes, dataMemoryPercent, versions }) => ({
        id,
        name,
        license,
        memory: minMemoryBytes / 2 ** 20,
        ...(dataMemoryPercent === null ? {} : { data: dataMemoryPercent }),
        majors: versions.map((version) => version.major),
      })),
    ).toEqual([
      {
        id: 'postgresql',
        name: 'PostgreSQL',
        license: 'PostgreSQL License',
        memory: 256,
        majors: ['18', '17', '16'],
      },
      { id: 'mysql', name: 'MySQL', license: 'GPL-2.0', memory: 512, majors: ['9.7', '8.4'] },
      {
        id: 'mariadb',
        name: 'MariaDB',
        license: 'GPL-2.0',
        memory: 256,
        majors: ['12.3', '11.8'],
      },
      {
        id: 'redis',
        name: 'Redis',
        license: 'AGPL-3.0',
        memory: 512,
        data: 33,
        majors: ['8.2'],
      },
    ]);
  });

  it('pins each major to one image of it, by tag and digest', () => {
    // One release of the base for each: another C library may sort text another way, and an index
    // built under the first is then wrong.
    const tags = {
      postgresql: ['postgres', 'trixie'],
      mysql: ['mysql', 'oraclelinux9'],
      mariadb: ['mariadb', 'noble'],
      redis: ['redis', 'bookworm'],
    } as const;
    for (const { id, versions } of ENGINES)
      for (const { major, image } of versions) {
        const [repository, base] = tags[id];
        const version = `${major.replace('.', '\\.')}\\.[0-9]+`;
        expect(image).toMatch(new RegExp(`^${repository}:${version}-${base}@sha256:[0-9a-f]{64}$`));
      }
    expect(new Set(images).size).toBe(images.length);
  });
});
