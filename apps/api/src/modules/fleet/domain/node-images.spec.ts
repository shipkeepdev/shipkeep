import { pinnedByDigest, REMOVAL_RETRY_MS, removalDue, removesImages } from './node-images';

describe('the images a node holds (#217)', () => {
  it('asks nothing of an agent that does not know the action', () => {
    for (const version of ['dev', '0.1.0-beta.4', '0.1.0', '0.2.0-alpha.1'])
      expect(removesImages(version), version).toBe(true);
    for (const version of ['0.1.0-beta.3', '0.1.0-alpha.8', '', 'devel', 'latest', null, undefined])
      expect(removesImages(version), String(version)).toBe(false);
  });

  it('leaves an image alone for a day once its removal was asked for', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    const image = (removalAskedAt: Date | null) => ({
      nodeId: 'n',
      reference: 'acme/api',
      removalAskedAt,
    });
    expect(removalDue(image(null), now)).toBe(true);
    expect(removalDue(image(now), now)).toBe(false);
    expect(removalDue(image(new Date(now.getTime() - REMOVAL_RETRY_MS + 1)), now)).toBe(false);
    expect(removalDue(image(new Date(now.getTime() - REMOVAL_RETRY_MS)), now)).toBe(true);
  });

  it('records only what an agent pulls: a repository and a digest', () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(pinnedByDigest(`registry.example.com:5000/acme/api@${digest}`)).toBe(true);
    for (const reference of [
      'nginx',
      'nginx:latest',
      digest,
      `@${digest}`,
      `nginx@${digest}x`,
      `a b@${digest}`,
      `${'a'.repeat(450)}@${digest}`,
    ])
      expect(pinnedByDigest(reference), reference).toBe(false);
  });
});
