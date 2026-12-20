import { parseReleaseVersion, type ReleaseVersion } from '../domain/agent-upgrade';

import {
  CONTROL_PLANE_RELEASE_LIMITS,
  GithubControlPlaneReleases,
  releasesOf,
} from './github-control-plane-releases';

const LIST = 'https://api.github.com/repos/shipkeepdev/shipkeep/releases?per_page=30';
const SIGNATURE =
  'https://github.com/shipkeepdev/shipkeep/releases/download/v0.2.0/shipkeep-control-plane_0.2.0.tar.gz.sigstore.json';
const BUNDLE = JSON.stringify({ mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json' });

function version(text: string): ReleaseVersion {
  const parsed = parseReleaseVersion(text);
  if (!parsed) throw new Error(text);
  return parsed;
}

/** A release as GitHub lists it, with the files `release.yml` publishes. */
function entry(text: string, changes: Record<string, unknown> = {}) {
  const file = (name: string) => ({ name, state: 'uploaded', browser_download_url: 'https://x' });
  return {
    tag_name: `v${text}`,
    draft: false,
    prerelease: text.includes('-'),
    html_url: 'https://evil.example.com/',
    assets: [
      file('checksums.txt'),
      file(`shipkeep-control-plane_${text}.tar.gz`),
      file(`shipkeep-control-plane_${text}.tar.gz.sigstore.json`),
    ],
    ...changes,
  };
}
const texts = (list: unknown) =>
  releasesOf(JSON.stringify(list)).map(({ version: { text }, prerelease }) => [text, prerelease]);

/** GitHub as one answer, whatever it is asked; every request is recorded. */
function github(answer: (url: URL) => Response | Promise<Response>, waitMs?: number) {
  const asked: { url: string; headers: Readonly<Record<string, string>> | undefined }[] = [];
  let now = 0;
  const releases = new GithubControlPlaneReleases(
    async (url, _signal, headers) => {
      asked.push({ url: url.href, headers });
      return answer(url);
    },
    () => now,
    waitMs,
  );
  return {
    releases,
    asked,
    later: (ms: number) => {
      now += ms;
    },
  };
}
const ok = (body: string) => new Response(body, { status: 200 });

describe('GithubControlPlaneReleases', () => {
  it('counts a published release that holds the bundle and its signature', () => {
    expect(
      texts([
        entry('0.3.0', { draft: true }),
        entry('0.2.0'),
        entry('0.2.0-beta.1'),
        // Marked by hand on GitHub: held back, whatever its version.
        entry('0.1.9', { prerelease: true }),
      ]),
    ).toEqual([
      ['0.2.0', false],
      ['0.2.0-beta.1', true],
      ['0.1.9', true],
    ]);
  });

  it('leaves out what is not such a release, and repeats none of it', () => {
    const [bundle, signature] = [
      { name: 'shipkeep-control-plane_0.2.0.tar.gz', state: 'uploaded' },
      { name: 'shipkeep-control-plane_0.2.0.tar.gz.sigstore.json', state: 'uploaded' },
    ];
    for (const one of [
      // As v0.1.0-beta.1 was published, whose bundle is missing.
      entry('0.2.0', { assets: [signature] }),
      entry('0.2.0', { assets: [bundle] }),
      entry('0.2.0', { assets: [bundle, { ...signature, state: 'starter' }] }),
      entry('0.2.0', { assets: 'shipkeep-control-plane_0.2.0.tar.gz' }),
      entry('0.2.0', { assets: [null, 7, bundle] }),
      entry('0.2.0', { tag_name: '0.2.0' }),
      entry('0.2.0', { tag_name: 'v0.2.0; rm -rf /' }),
      entry('0.2.0', { tag_name: 'v../../0.2.0' }),
      entry('0.2.0', { tag_name: ['v0.2.0'] }),
      entry('0.2.0', { draft: undefined }),
      // Another version's files.
      entry('0.2.0', { tag_name: 'v0.2.1' }),
      null,
      'v0.2.0',
      [],
    ])
      expect(texts([one]), JSON.stringify(one)).toEqual([]);
    for (const body of ['', '{}', 'null', '<html>'])
      expect(() => releasesOf(body), body).toThrow('json');
  });

  it('asks the one address, names nobody, and follows no redirect', async () => {
    const { releases, asked } = github(() => ok(JSON.stringify([entry('0.2.0')])));
    expect((await releases.list())?.map((one) => one.version.text)).toEqual(['0.2.0']);
    expect(asked).toEqual([
      {
        url: LIST,
        headers: {
          accept: 'application/vnd.github+json',
          'user-agent': 'shipkeep',
          'x-github-api-version': '2022-11-28',
        },
      },
    ]);

    const moved = github(
      () =>
        new Response('', {
          status: 301,
          headers: { location: 'https://api.github.com/repositories/1/releases' },
        }),
    );
    expect(await moved.releases.list()).toBeNull();
    expect(moved.asked).toHaveLength(1);
  });

  it('keeps an answer for an hour, and a failure for a few minutes', async () => {
    const { keepMs, retryMs } = CONTROL_PLANE_RELEASE_LIMITS;
    let body = JSON.stringify([entry('0.2.0')]);
    const { releases, asked, later } = github(() => ok(body));
    await releases.list();
    body = 'not json';
    later(keepMs - 1);
    expect(await releases.list()).toHaveLength(1);
    expect(asked).toHaveLength(1);
    later(1);
    expect(await releases.list()).toBeNull();
    expect(asked).toHaveLength(2);
    body = JSON.stringify([entry('0.2.0'), entry('0.3.0')]);
    later(retryMs - 1);
    expect(await releases.list()).toBeNull();
    expect(asked).toHaveLength(2);
    later(1);
    expect(await releases.list()).toHaveLength(2);
    expect(asked).toHaveLength(3);
  });

  it('never holds a page for GitHub, and gives the next one the answer it was late with', async () => {
    let arrive: (response: Response) => void = () => undefined;
    const { releases, asked } = github(
      () =>
        new Promise<Response>((resolve) => {
          arrive = resolve;
        }),
      5,
    );
    expect(await Promise.all([releases.list(), releases.list()])).toEqual([null, null]);
    expect(asked).toHaveLength(1);
    arrive(ok(JSON.stringify([entry('0.2.0')])));
    await vi.waitFor(async () => {
      expect(await releases.list()).toHaveLength(1);
    });
    expect(asked).toHaveLength(1);
  });

  it('refuses an answer past its bound, another status, and a network that fails', async () => {
    const { listBytes } = CONTROL_PLANE_RELEASE_LIMITS;
    for (const answer of [
      () => ok(`[${' '.repeat(listBytes)}]`),
      () => new Response('[]', { headers: { 'content-length': String(listBytes + 1) } }),
      () => new Response('{"message":"API rate limit exceeded"}', { status: 403 }),
      () => Promise.reject(new TypeError('fetch failed')),
    ])
      expect(await github(answer).releases.list()).toBeNull();
  });

  it("reads a release's signature from GitHub's release hosts only", async () => {
    const { releases, asked } = github(() => ok(BUNDLE));
    expect(await releases.signature(version('0.2.0'))).toEqual(new TextEncoder().encode(BUNDLE));
    expect(asked.map((one) => one.url)).toEqual([SIGNATURE]);
    for (const answer of [
      () => ok('{"mediaType":"text/html"}'),
      () => ok('x'.repeat(64 * 1024 + 1)),
      () => new Response('', { status: 404 }),
      () => new Response('', { status: 302, headers: { location: 'https://evil.example.com/x' } }),
      () => Promise.reject(new TypeError('fetch failed')),
    ]) {
      const refused = github(answer);
      expect(await refused.releases.signature(version('0.2.0'))).toBeNull();
      expect(refused.asked).toHaveLength(1);
    }
  });
});
