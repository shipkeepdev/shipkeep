import { manifestParts, RegistryTally } from './registry-size';

const digest = (c: string) => `sha256:${c.repeat(64)}`;

describe('manifestParts', () => {
  it('reads the configuration and the layers of an image manifest', () => {
    expect(
      manifestParts({
        schemaVersion: 2,
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        config: { mediaType: 'x', digest: digest('a'), size: 1200 },
        layers: [
          { mediaType: 'y', digest: digest('b'), size: 50_000_000 },
          { mediaType: 'y', digest: digest('c'), size: 3 },
        ],
      }),
    ).toEqual({
      blobs: [
        { digest: digest('a'), size: 1200 },
        { digest: digest('b'), size: 50_000_000 },
        { digest: digest('c'), size: 3 },
      ],
      children: [],
    });
    // Docker's schema 2 has the same shape.
    expect(
      manifestParts({
        mediaType: 'application/vnd.docker.distribution.manifest.v2+json',
        config: { digest: digest('a'), size: 1 },
        layers: [],
      }).blobs,
    ).toEqual([{ digest: digest('a'), size: 1 }]);
  });

  it('reads the manifests an index names, a build and its attestations', () => {
    expect(
      manifestParts({
        mediaType: 'application/vnd.oci.image.index.v1+json',
        manifests: [
          { digest: digest('d'), size: 500 },
          { digest: digest('e'), size: 600 },
        ],
      }),
    ).toEqual({ blobs: [], children: [digest('d'), digest('e')] });
    expect(
      manifestParts({
        mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json',
        manifests: [{ digest: digest('d'), size: 500 }],
      }).children,
    ).toEqual([digest('d')]);
  });

  it('skips what is not a well-formed descriptor, and every other document', () => {
    expect(
      manifestParts({
        config: { digest: 'sha256:../../etc/passwd', size: 1 },
        layers: [
          { digest: digest('b'), size: -1 },
          { digest: digest('b'), size: 1.5 },
          { digest: digest('b'), size: '12' },
          { digest: digest('b'), size: Number.MAX_SAFE_INTEGER + 2 },
          { digest: `sha512:${'b'.repeat(128)}`, size: 1 },
          { digest: digest('B'), size: 1 },
          null,
          'layer',
          { digest: digest('c'), size: 7 },
        ],
      }),
    ).toEqual({ blobs: [{ digest: digest('c'), size: 7 }], children: [] });
    for (const value of [null, undefined, 'manifest', 42, [], { layers: 'x' }, { manifests: {} }])
      expect(manifestParts(value), JSON.stringify(value)).toEqual({ blobs: [], children: [] });
  });
});

describe('RegistryTally', () => {
  it('counts each blob once for the organization, across tags and repositories', () => {
    const tally = new RegistryTally();
    tally.add({ digest: digest('a'), size: 100 });
    tally.add({ digest: digest('b'), size: 50 });
    // A base layer shared by another release, or another application.
    tally.add({ digest: digest('a'), size: 100 });
    expect(tally.bytes).toBe(150);
  });

  it('refuses to read past its bound of manifests', () => {
    const tally = new RegistryTally(2);
    tally.manifest();
    tally.manifest();
    expect(() => {
      tally.manifest();
    }).toThrow(/manifests/);
  });
});
