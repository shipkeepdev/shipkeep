import { createVerify, generateKeyPairSync } from 'node:crypto';

import { ServiceUnavailableException } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import { GithubApiClient, type GithubFetch } from './github-api.client';

/** As GitHub mints them since October 2026: `ghs_APPID_JWT`, about 520 characters. */
const token = new Secret(
  `ghs_929292_${'fakeHeader'.repeat(4)}.${'fake-Claims_'.repeat(30)}.${'f'.repeat(86)}`,
);
const NOW = new Date('2026-11-25T12:00:00Z');

function github(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const send: GithubFetch = async (url, init) => {
    calls.push({ url, init });
    return answer(url, init);
  };
  return { client: new GithubApiClient(send), calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const repository = (id: number) => ({
  id,
  full_name: `acme-corp/r${String(id)}`,
  default_branch: 'main',
  private: false,
});

describe('GitHub REST API as the App', () => {
  it('signs the App JWT with its private key, RS256', () => {
    // A key made for this test only, never written anywhere.
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const jwt = github(() => json(200, {}))
      .client.appJwt(42, new Secret(pem), NOW)
      .expose();
    const [header = '', claims = '', signature = ''] = jwt.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({
      iat: 1795607940,
      exp: 1795608540,
      iss: '42',
    });
    const verify = createVerify('RSA-SHA256');
    verify.update(`${header}.${claims}`);
    expect(verify.verify(publicKey, signature, 'base64url')).toBe(true);
    expect(() =>
      github(() => json(200, {})).client.appJwt(42, new Secret('not a key'), NOW),
    ).toThrow(ServiceUnavailableException);
  });

  it('asks GitHub about an installation as the App, and takes its answer alone (#844)', async () => {
    const now = new Date('2026-12-20T10:00:00Z');
    const answer = (overrides: object = {}) => ({
      id: 7,
      app_id: 929292,
      account: { login: 'acme-corp', type: 'Organization' },
      repository_selection: 'all',
      updated_at: '2026-12-20T09:00:00Z',
      suspended_at: null,
      ...overrides,
    });
    const ask = (reply: () => Response, id = 7) => {
      const { client, calls } = github(reply);
      return { calls, read: client.installation(new Secret('jwt'), 929292, id, now) };
    };
    const found = ask(() => json(200, answer()));
    expect(await found.read).toMatchObject({ installationId: 7, repositorySelection: 'all' });
    expect(found.calls[0]?.url).toBe('https://api.github.com/app/installations/7');
    // Another App's installation is a 404, as one that never was.
    expect(await ask(() => json(404, { message: 'Not Found' })).read).toBeUndefined();
    // The key no longer signs for an App: replacing it is the way out, not trying again.
    await expect(ask(() => json(401, { message: 'secret detail' })).read).rejects.toMatchObject({
      code: 'github_app_refused',
    });
    for (const wrong of [answer({ app_id: 1 }), answer({ id: 8 }), [], 'text'])
      await expect(ask(() => json(200, wrong as object)).read).rejects.toThrow(
        'GitHub could not be reached',
      );
    // Never in a URL: an identifier that is not one.
    for (const id of [0, -7, 1.5, Number.NaN, 2 ** 60]) {
      const { calls, read } = ask(() => json(200, answer()), id);
      expect(await read).toBeUndefined();
      expect(calls).toEqual([]);
    }
  });

  it('shows a status on a commit, and tells a refusal from being asked to wait (#845)', async () => {
    const status = {
      commitSha: 'a'.repeat(40),
      state: 'failure' as const,
      context: 'shipkeep/shop/production/billing',
      description: 'Could not deploy billing to production',
      url: 'https://cp.example.com/orgs/1',
    };
    const { client, calls } = github(() => json(201, { id: 1, state: 'failure' }));
    expect(await client.createStatus(token, 'acme-corp/web', status)).toBe('shown');
    expect(calls[0]?.url).toBe(
      `https://api.github.com/repos/acme-corp/web/statuses/${'a'.repeat(40)}`,
    );
    expect(calls[0]?.init.method).toBe('POST');
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      state: 'failure',
      target_url: 'https://cp.example.com/orgs/1',
      description: 'Could not deploy billing to production',
      context: 'shipkeep/shop/production/billing',
    });
    const answered = (reply: () => Response) =>
      github(reply).client.createStatus(token, 'acme-corp/web', status);
    for (const code of [403, 404, 422])
      expect(await answered(() => json(code, { message: 'no' })), String(code)).toBe('refused');
    for (const waiting of [
      new Response('{}', { status: 403, headers: { 'retry-after': '60' } }),
      new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
      new Response('{}', { status: 429 }),
      new Response('busy', { status: 502 }),
    ])
      await expect(answered(() => waiting)).rejects.toThrow('GitHub could not be reached');
    // Nothing is sent for a name or a commit that could change the URL or the body's meaning.
    for (const [name, change] of [
      ['acme-corp/..', {}],
      ['acme-corp/web/../x', {}],
      ['acme-corp/web', { commitSha: '../../pulls' }],
      ['acme-corp/web', { context: 'a\nb' }],
      ['acme-corp/web', { description: '' }],
    ] as const) {
      const sent = github(() => json(201, {}));
      await expect(
        sent.client.createStatus(token, name, { ...status, ...change }),
      ).rejects.toThrow();
      expect(sent.calls).toEqual([]);
    }
  });

  it('asks for an installation token with the scope a call needs', async () => {
    const { client, calls } = github(() =>
      json(201, { token: token.expose(), expires_at: '2026-11-25T13:00:00Z' }),
    );
    const answer = await client.installationToken(new Secret('jwt'), 7, {
      repositoryIds: [5],
      permissions: { contents: 'read' },
    });
    expect(calls[0]?.url).toBe('https://api.github.com/app/installations/7/access_tokens');
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: 'Bearer jwt', 'x-github-api-version': '2022-11-28' },
    });
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      repository_ids: [5],
      permissions: { contents: 'read' },
    });
    expect(answer?.token.expose()).toBe(token.expose());
  });

  it('has no token for a repository the installation does not include, which GitHub refuses', async () => {
    const { client } = github(() => json(422, { message: 'There is at least one repository' }));
    expect(
      await client.installationToken(new Secret('jwt'), 7, {
        repositoryIds: [5],
        permissions: { contents: 'read' },
      }),
    ).toBeUndefined();
    // Asked for no repository, a refusal is GitHub being unavailable, never an empty answer.
    await expect(
      client.installationToken(new Secret('jwt'), 7, { permissions: { metadata: 'read' } }),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('lists repositories page by page, up to a limit', async () => {
    const { client, calls } = github((url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      const ids = page === 1 ? Array.from({ length: 100 }, (_, i) => i + 1) : [101, 102];
      return json(200, { total_count: 102, repositories: ids.map(repository) });
    });
    const all = await client.repositories(token, 7, 500);
    expect(all.repositories).toHaveLength(102);
    expect(all.truncated).toBe(false);
    expect(calls).toHaveLength(2);
    const few = await github((url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      const ids = Array.from({ length: 100 }, (_, i) => (page - 1) * 100 + i + 1);
      return json(200, { total_count: 1000, repositories: ids.map(repository) });
    }).client.repositories(token, 7, 150);
    expect(few.repositories).toHaveLength(150);
    expect(few.truncated).toBe(true);
  });

  it("reads a branch head, an unknown branch, and encodes the branch's slashes", async () => {
    const { client, calls } = github((url) =>
      url.endsWith('/missing')
        ? new Response(null, { status: 404 })
        : json(200, { commit: { sha: 'b'.repeat(40) } }),
    );
    expect(await client.branchHead(token, 'acme-corp/web', 'feature/login')).toBe('b'.repeat(40));
    expect(calls[0]?.url).toBe(
      'https://api.github.com/repos/acme-corp/web/branches/feature%2Flogin',
    );
    expect(await client.branchHead(token, 'acme-corp/web', 'missing')).toBeUndefined();
    // A dot segment is never sent: GitHub would resolve it to another resource.
    const before = calls.length;
    expect(await client.branchHead(token, 'acme-corp/..', 'main')).toBeUndefined();
    expect(await client.branchHead(token, 'acme-corp/web', '.')).toBeUndefined();
    expect(calls).toHaveLength(before);
  });

  it('is unavailable on any other answer, without repeating GitHub, and revokes at best', async () => {
    for (const make of [
      () => new Response('internal detail', { status: 500 }),
      () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
      () => json(200, { repositories: 'not a page' }),
      () => new Response('x'.repeat((2 << 20) + 1), { status: 200 }),
      () => Promise.reject(new TypeError('network down')),
    ]) {
      const error = await github(make)
        .client.repositories(token, 7, 10)
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(ServiceUnavailableException);
      expect((error as Error).message).not.toMatch(/internal detail|evil|network/);
    }
    // A revocation says whether GitHub no longer honours the token: revoked now, or no longer
    // valid; never when GitHub could not be asked.
    for (const [make, done] of [
      [() => new Response(null, { status: 204 }), true],
      [() => new Response(null, { status: 401 }), true],
      [() => new Response('internal detail', { status: 500 }), false],
      [() => Promise.reject(new TypeError('down')), false],
    ] as const)
      expect(await github(make).client.revoke(token)).toBe(done);
    // An entry GitHub could not have sent is left out, not the page.
    const page = await github(() =>
      json(200, { total_count: 2, repositories: [repository(0), repository(7)] }),
    ).client.repositories(token, 7, 10);
    expect(page.repositories.map((entry) => entry.id)).toEqual([7]);
  });

  it('reads a repository by its identifier, and refuses an answer about another one', async () => {
    const { client, calls } = github(() => json(200, repository(7)));
    expect(await client.repository(token, 3, 7)).toMatchObject({
      installationId: 3,
      id: 7,
      fullName: 'acme-corp/r7',
    });
    expect(calls[0]?.url).toBe('https://api.github.com/repositories/7');
    expect(
      await github(() => new Response(null, { status: 404 })).client.repository(token, 3, 7),
    ).toBeUndefined();
    await expect(
      github(() => json(200, repository(8))).client.repository(token, 3, 7),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('reads a file at a commit as raw text, bounded, and never sends a path trick', async () => {
    const commit = 'd'.repeat(40);
    const { client, calls } = github(() => new Response('version: 1\n', { status: 200 }));
    expect(await client.file(token, 'acme-corp/web', 'deploy/prod env.yml', commit)).toBe(
      'version: 1\n',
    );
    expect(calls[0]?.url).toBe(
      `https://api.github.com/repos/acme-corp/web/contents/deploy/prod%20env.yml?ref=${commit}`,
    );
    expect(new Headers(calls[0]?.init.headers).get('accept')).toBe('application/vnd.github.raw');
    expect(
      await github(() => new Response(null, { status: 404 })).client.file(
        token,
        'acme-corp/web',
        'shipkeep.yml',
        commit,
      ),
    ).toBeUndefined();
    // Larger than the largest shipkeep.yml: GitHub is unavailable, nothing is kept.
    await expect(
      github(() => new Response('x'.repeat(256 * 1024 + 1), { status: 200 })).client.file(
        token,
        'acme-corp/web',
        'shipkeep.yml',
        commit,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    const before = calls.length;
    for (const [name, path, ref] of [
      ['acme-corp/..', 'shipkeep.yml', commit],
      ['acme-corp/web', '../secrets.yml', commit],
      ['acme-corp/web', 'shipkeep.yml', 'main'],
      ['acme-corp/web', 'shipkeep.yml', `${commit}&x=1`],
    ] as const)
      expect(await client.file(token, name, path, ref)).toBeUndefined();
    expect(calls).toHaveLength(before);
  });
});

describe('what a look at a repository reads (ADR 0039)', () => {
  const commit = 'd'.repeat(40);
  const entry = (path: string, rest: object = {}) => ({
    path,
    type: 'blob',
    mode: '100644',
    size: 10,
    sha: 'e'.repeat(40),
    ...rest,
  });

  it('lists the regular files of a commit, with their sizes', async () => {
    const { client, calls } = github(() =>
      json(200, {
        truncated: false,
        tree: [
          entry('Dockerfile'),
          entry('bin/run', { mode: '100755', size: 70 }),
          entry('src', { type: 'tree', mode: '040000', size: undefined }),
          entry('link', { mode: '120000' }),
          entry('module', { type: 'commit', mode: '160000' }),
          entry('../up'),
          entry('/etc/passwd'),
          entry('a\u0000b'),
          entry('a\\b'),
          entry('huge', { size: -1 }),
          entry('x'.repeat(1025)),
          null,
          { path: 3 },
        ],
      }),
    );
    const { files, whole } = await client.tree(token, 'acme-corp/web', commit);
    expect([...files]).toEqual([
      ['Dockerfile', 10],
      ['bin/run', 70],
    ]);
    expect(whole).toBe(true);
    expect(calls.map(({ url }) => url)).toEqual([
      `https://api.github.com/repos/acme-corp/web/git/trees/${commit}?recursive=1`,
    ]);
  });

  it('keeps to the root when the list is cut, or longer than it reads', async () => {
    for (const all of [
      () => json(200, { truncated: true, tree: [entry('a/b/package.json')] }),
      () => new Response(new Uint8Array((8 << 20) + 1), { status: 200 }),
    ]) {
      const { client, calls } = github((url) =>
        url.endsWith('?recursive=1')
          ? all()
          : json(200, { truncated: false, tree: [entry('package.json')] }),
      );
      const { files, whole } = await client.tree(token, 'acme-corp/web', commit);
      expect([[...files.keys()], whole, calls.length]).toEqual([['package.json'], false, 2]);
    }
  });

  it('is unavailable for any other answer, and asks nothing for a name or a commit that is not one', async () => {
    for (const answer of [
      () => json(200, {}),
      () => json(200, { tree: [], truncated: 'no' }),
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 500 }),
    ])
      await expect(
        github(answer).client.tree(token, 'acme-corp/web', commit),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    const { client, calls } = github(() => json(200, {}));
    for (const [name, at] of [
      ['acme-corp/..', commit],
      ['acme-corp/web', 'main'],
      ['acme-corp/web', `${commit}?x`],
    ] as const) {
      await expect(client.tree(token, name, at)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(await client.text(token, name, 'Dockerfile', at, 100)).toBeUndefined();
    }
    expect(await client.text(token, 'acme-corp/web', '../Dockerfile', commit, 100)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('reads any file as text, and none larger than asked', async () => {
    const { client, calls } = github(() => new Response('x'.repeat(100), { status: 200 }));
    const read = (max: number) =>
      client.text(token, 'acme-corp/web', 'web app/.env.example', commit, max);
    expect(await read(100)).toBe('x'.repeat(100));
    expect(await read(99)).toBeUndefined();
    expect(calls[0]?.url).toBe(
      `https://api.github.com/repos/acme-corp/web/contents/web%20app/.env.example?ref=${commit}`,
    );
    expect(
      await github(() => new Response(null, { status: 404 })).client.text(
        token,
        'acme-corp/web',
        'gone',
        commit,
        100,
      ),
    ).toBeUndefined();
  });
});

describe('the writes of a configuration change (#214)', () => {
  const commit = 'c'.repeat(40);
  /** The JSON body a call sent. */
  const sent = (call: { init: RequestInit } | undefined): unknown => {
    const body = call?.init.body;
    if (typeof body !== 'string') throw new Error('The call sent no text body.');
    return JSON.parse(body) as unknown;
  };
  const blob = 'b'.repeat(40);
  const encoded = (text: string) =>
    // GitHub cuts the base64 into lines of 60 characters.
    (
      Buffer.from(text, 'utf8')
        .toString('base64')
        .match(/.{1,60}/g) ?? []
    ).join('\n');

  it('reads a file at a branch with its blob, and only a UTF-8 file of a bounded size', async () => {
    const text = 'version: 1\nname: web # the storefront\n';
    const { client, calls } = github(() =>
      json(200, { type: 'file', encoding: 'base64', sha: blob, content: encoded(text) }),
    );
    expect(
      await client.fileAt(token, 'acme-corp/web', 'deploy/shipkeep.yml', 'release/2.x'),
    ).toEqual({ blobSha: blob, text });
    expect(calls[0]?.url).toBe(
      'https://api.github.com/repos/acme-corp/web/contents/deploy/shipkeep.yml?ref=release%2F2.x',
    );
    expect(new Headers(calls[0]?.init.headers).get('accept')).toBe('application/vnd.github+json');
    expect(
      await github(() => new Response(null, { status: 404 })).client.fileAt(
        token,
        'acme-corp/web',
        'shipkeep.yml',
        commit,
      ),
    ).toBeUndefined();
    for (const answer of [
      { type: 'dir', encoding: 'base64', sha: blob, content: '' },
      { type: 'file', encoding: 'none', sha: blob, content: '' },
      { type: 'file', encoding: 'base64', sha: 'short', content: encoded(text) },
      {
        type: 'file',
        encoding: 'base64',
        sha: blob,
        content: Buffer.from([0xff, 0xfe]).toString('base64'),
      },
      { type: 'file', encoding: 'base64', sha: blob, content: encoded('x'.repeat(256 * 1024 + 1)) },
    ])
      await expect(
        github(() => json(200, answer)).client.fileAt(
          token,
          'acme-corp/web',
          'shipkeep.yml',
          'main',
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('creates a branch at a commit, and says when the name is taken or GitHub refuses it', async () => {
    const { client, calls } = github(() => json(201, { ref: 'refs/heads/shipkeep/config-1' }));
    expect(await client.createBranch(token, 'acme-corp/web', 'shipkeep/config-1', commit)).toBe(
      true,
    );
    expect(calls[0]?.url).toBe('https://api.github.com/repos/acme-corp/web/git/refs');
    expect(calls[0]?.init.method).toBe('POST');
    expect(sent(calls[0])).toEqual({
      ref: 'refs/heads/shipkeep/config-1',
      sha: commit,
    });
    // 422 means a taken name only when the branch is there.
    const taken = github((url) =>
      url.endsWith('/git/refs')
        ? json(422, { message: 'Reference already exists' })
        : json(200, { commit: { sha: commit } }),
    );
    expect(
      await taken.client.createBranch(token, 'acme-corp/web', 'shipkeep/config-1', commit),
    ).toBe(false);
    expect(taken.calls[1]?.url).toBe(
      'https://api.github.com/repos/acme-corp/web/branches/shipkeep%2Fconfig-1',
    );
    // A 422 with no branch there is GitHub refusing the branch, as a rule on names does: a
    // refused change, not GitHub unavailable.
    const refused = github((url) =>
      url.endsWith('/git/refs')
        ? json(422, { message: 'Validation Failed' })
        : new Response(null, { status: 404 }),
    );
    expect(
      await refused.client.createBranch(token, 'acme-corp/web', 'shipkeep/config-1', commit),
    ).toBe('refused');
    // A failure to ask stays GitHub unavailable.
    await expect(
      github(() => json(500, {})).client.createBranch(
        token,
        'acme-corp/web',
        'shipkeep/config-1',
        commit,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("reads a commit's message, and finds the open pull request of a branch", async () => {
    const { client, calls } = github((url) =>
      url.includes('/git/commits/')
        ? json(200, { sha: commit, message: 'Change it\n\nShipkeep-Change: abc' })
        : json(200, [{ number: 7, html_url: 'https://github.com/acme-corp/web/pull/7' }]),
    );
    expect(await client.commitMessage(token, 'acme-corp/web', commit)).toBe(
      'Change it\n\nShipkeep-Change: abc',
    );
    expect(calls[0]?.url).toBe(`https://api.github.com/repos/acme-corp/web/git/commits/${commit}`);
    expect(
      await client.openPullRequestFrom(token, 'acme-corp/web', 'shipkeep/config-1', 'main'),
    ).toEqual({ number: 7, url: 'https://github.com/acme-corp/web/pull/7' });
    expect(calls[1]?.url).toBe(
      'https://api.github.com/repos/acme-corp/web/pulls?state=open&head=acme-corp%3Ashipkeep%2Fconfig-1&base=main&per_page=1',
    );
    // None open, or no such commit.
    expect(
      await github(() => json(200, [])).client.openPullRequestFrom(
        token,
        'acme-corp/web',
        'shipkeep/config-1',
        'main',
      ),
    ).toBeUndefined();
    expect(
      await github(() => new Response(null, { status: 404 })).client.commitMessage(
        token,
        'acme-corp/web',
        commit,
      ),
    ).toBeUndefined();
    // An answer that is not what was asked is GitHub unavailable.
    await expect(
      github(() => json(200, { number: 7 })).client.openPullRequestFrom(
        token,
        'acme-corp/web',
        'shipkeep/config-1',
        'main',
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  // #600: an attempt that resumes after a crash finds the commit an earlier one made among those
  // since the change's base, and a pull request whatever became of it.
  it('lists the commits of a branch from its head, page by page, and finds any pull request of a branch', async () => {
    const other = 'd'.repeat(40);
    const { client, calls } = github((url) =>
      url.includes('/commits?')
        ? json(200, [
            { sha: commit, commit: { message: 'Change it\n\nShipkeep-Change: abc' } },
            { sha: other, commit: { message: 'Fix the port' } },
          ])
        : json(200, [
            {
              number: 8,
              html_url: 'https://github.com/acme-corp/web/pull/8',
              head: { sha: commit },
              state: 'closed',
              merged_at: null,
              created_at: '2026-12-18T11:00:00Z',
            },
          ]),
    );
    expect(await client.commits(token, 'acme-corp/web', commit, 2)).toEqual([
      { sha: commit, message: 'Change it\n\nShipkeep-Change: abc' },
      { sha: other, message: 'Fix the port' },
    ]);
    expect(calls[0]?.url).toBe(
      `https://api.github.com/repos/acme-corp/web/commits?sha=${commit}&per_page=100&page=2`,
    );
    // Whatever became of it, its branch deleted included: its head commit comes with it.
    expect(
      await client.pullRequestFrom(token, 'acme-corp/web', 'shipkeep/config-1', 'main'),
    ).toEqual({
      number: 8,
      url: 'https://github.com/acme-corp/web/pull/8',
      headSha: commit,
      state: 'closed',
      merged: false,
      createdAt: new Date('2026-12-18T11:00:00Z'),
    });
    expect(calls[1]?.url).toBe(
      'https://api.github.com/repos/acme-corp/web/pulls?state=all&head=acme-corp%3Ashipkeep%2Fconfig-1&base=main&per_page=1',
    );
    expect(
      await github(() => json(200, [])).client.pullRequestFrom(
        token,
        'acme-corp/web',
        'shipkeep/config-1',
        'main',
      ),
    ).toBeUndefined();
    // Merged, its merge time is all it says of it.
    expect(
      await github(() =>
        json(200, [
          {
            number: 8,
            html_url: 'https://github.com/acme-corp/web/pull/8',
            head: { sha: commit },
            state: 'closed',
            merged_at: '2026-12-18T11:30:00Z',
            created_at: '2026-12-18T11:00:00Z',
          },
        ]),
      ).client.pullRequestFrom(token, 'acme-corp/web', 'shipkeep/config-1', 'main'),
    ).toMatchObject({ state: 'closed', merged: true });
    // One without a head commit, a state or a creation time it could have is GitHub unavailable,
    // not a pull request.
    const listed = {
      number: 8,
      html_url: 'https://github.com/acme-corp/web/pull/8',
      head: { sha: commit },
      state: 'open',
      merged_at: null,
      created_at: '2026-12-18T11:00:00Z',
    };
    for (const pull of [
      { ...listed, head: undefined },
      { ...listed, head: { sha: 'HEAD' } },
      { ...listed, head: { sha: 7 } },
      { ...listed, state: 'draft' },
      { ...listed, created_at: 'yesterday' },
      { ...listed, created_at: undefined },
      { ...listed, merged_at: 7 },
    ])
      await expect(
        github(() => json(200, [pull])).client.pullRequestFrom(
          token,
          'acme-corp/web',
          'shipkeep/config-1',
          'main',
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    // A head GitHub does not know.
    expect(
      await github(() => new Response(null, { status: 404 })).client.commits(
        token,
        'acme-corp/web',
        commit,
        1,
      ),
    ).toBeUndefined();
    // One entry that is not a commit makes the page unreadable: a lookup never skips one.
    for (const page of [
      [{ sha: 'HEAD', commit: { message: 'x' } }],
      [{ sha: commit, commit: { message: 7 } }],
      [{ sha: commit }],
      { sha: commit },
    ])
      await expect(
        github(() => json(200, page)).client.commits(token, 'acme-corp/web', commit, 1),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  // CodeRabbit on #704: a change branch left behind the head without the change is moved up to it.
  it('moves a branch only as a fast-forward, never forced', async () => {
    const { client, calls } = github(() => json(200, { ref: 'x' }));
    expect(
      await client.fastForwardBranch(token, 'acme-corp/web', 'shipkeep/config-1', commit),
    ).toBe(true);
    expect(calls[0]?.url).toBe(
      'https://api.github.com/repos/acme-corp/web/git/refs/heads/shipkeep/config-1',
    );
    expect(calls[0]?.init.method).toBe('PATCH');
    expect(sent(calls[0])).toEqual({ sha: commit, force: false });
    // No fast-forward, or no branch: GitHub refuses, and nothing moves.
    for (const status of [404, 422])
      expect(
        await github(() => new Response(null, { status })).client.fastForwardBranch(
          token,
          'acme-corp/web',
          'shipkeep/config-1',
          commit,
        ),
      ).toBe(false);
    await expect(
      github(() => new Response(null, { status: 500 })).client.fastForwardBranch(
        token,
        'acme-corp/web',
        'shipkeep/config-1',
        commit,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('commits one file over the blob it read, and says when GitHub refuses it', async () => {
    const text = 'version: 1\nname: web\n';
    const { client, calls } = github(() =>
      json(200, {
        content: { sha: 'e'.repeat(40) },
        commit: { sha: commit, html_url: `https://github.com/acme-corp/web/commit/${commit}` },
      }),
    );
    const change = {
      branch: 'main',
      path: 'shipkeep.yml',
      text,
      blobSha: blob,
      message: 'Set replicas to 3 in shipkeep.yml\n\nProposed in Shipkeep.',
    };
    expect(await client.writeFile(token, 'acme-corp/web', change)).toEqual({
      commitSha: commit,
      url: `https://github.com/acme-corp/web/commit/${commit}`,
    });
    expect(calls[0]?.url).toBe('https://api.github.com/repos/acme-corp/web/contents/shipkeep.yml');
    expect(calls[0]?.init.method).toBe('PUT');
    expect(sent(calls[0])).toEqual({
      message: change.message,
      content: Buffer.from(text).toString('base64'),
      sha: blob,
      branch: 'main',
    });
    for (const status of [409, 422])
      expect(
        await github(() => json(status, { message: 'protected' })).client.writeFile(
          token,
          'acme-corp/web',
          change,
        ),
      ).toBe('refused');
    // A page GitHub would not link to is not a commit of this write.
    await expect(
      github(() =>
        json(200, { commit: { sha: commit, html_url: 'https://evil.example/commit' } }),
      ).client.writeFile(token, 'acme-corp/web', change),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('creates a file that does not exist yet, and never replaces one that does (ADR 0039)', async () => {
    const page = `https://github.com/acme-corp/web/commit/${commit}`;
    const create = (status: number) => {
      const { client, calls } = github(() =>
        json(status, { commit: { sha: commit, html_url: page } }),
      );
      const change = {
        branch: 'main',
        path: 'shipkeep.yml',
        text: 'version: 1\n',
        blobSha: null,
        message: 'Add shipkeep.yml',
      };
      return { written: client.writeFile(token, 'acme-corp/web', change), calls };
    };
    const { written, calls } = create(201);
    expect(await written).toEqual({ commitSha: commit, url: page });
    expect(sent(calls[0])).not.toHaveProperty('sha');
    // GitHub wants the blob of a file that exists, and refuses without it.
    expect(await create(422).written).toBe('refused');
    await expect(create(200).written).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('opens a pull request, and says when GitHub refuses it', async () => {
    const { client, calls } = github(() =>
      json(201, { number: 42, html_url: 'https://github.com/acme-corp/web/pull/42' }),
    );
    const request = {
      head: 'shipkeep/config-1',
      base: 'main',
      title: 'Set replicas to 3 in shipkeep.yml',
      body: 'Proposed in Shipkeep.\n\nMerging it deploys the change.',
    };
    expect(await client.openPullRequest(token, 'acme-corp/web', request)).toEqual({
      number: 42,
      url: 'https://github.com/acme-corp/web/pull/42',
    });
    expect(calls[0]?.url).toBe('https://api.github.com/repos/acme-corp/web/pulls');
    expect(sent(calls[0])).toEqual(request);
    expect(
      await github(() =>
        json(422, { message: 'A pull request already exists' }),
      ).client.openPullRequest(token, 'acme-corp/web', request),
    ).toBe('refused');
  });

  it('sends no request for a name, a path, a ref or a text it could not have meant', async () => {
    const { client, calls } = github(() => json(200, {}));
    const write = {
      branch: 'main',
      path: 'shipkeep.yml',
      text: 'version: 1\n',
      blobSha: blob,
      message: 'Update shipkeep.yml',
    };
    const pull = { head: 'shipkeep/config-1', base: 'main', title: 'Update', body: 'Text' };
    for (const ref of ['a..b', 'main?x=1', '', 'refs/../x', '.hidden'])
      expect(await client.fileAt(token, 'acme-corp/web', 'shipkeep.yml', ref)).toBeUndefined();
    expect(await client.fileAt(token, '../etc', 'shipkeep.yml', 'main')).toBeUndefined();
    expect(
      await client.fileAt(token, 'acme-corp/web', '../../etc/passwd.yml', 'main'),
    ).toBeUndefined();
    for (const attempt of [
      () => client.createBranch(token, 'acme-corp/web', 'a..b', commit),
      () => client.createBranch(token, 'acme-corp/web', 'shipkeep/x', 'HEAD'),
      () => client.createBranch(token, 'acme/web/extra', 'shipkeep/x', commit),
      () => client.writeFile(token, 'acme-corp/web', { ...write, path: 'a/../shipkeep.yml' }),
      () => client.writeFile(token, 'acme-corp/web', { ...write, path: 'shipkeep.json' }),
      () => client.writeFile(token, 'acme-corp/web', { ...write, branch: 'main~1' }),
      () => client.writeFile(token, 'acme-corp/web', { ...write, blobSha: 'HEAD' }),
      () => client.writeFile(token, 'acme-corp/web', { ...write, message: '' }),
      () => client.writeFile(token, 'acme-corp/web', { ...write, message: 'a\u0000b' }),
      () =>
        client.writeFile(token, 'acme-corp/web', { ...write, text: 'x'.repeat(256 * 1024 + 1) }),
      () => client.openPullRequest(token, 'acme-corp/web', { ...pull, title: 'two\nlines' }),
      () => client.openPullRequest(token, 'acme-corp/web', { ...pull, title: 'x'.repeat(257) }),
      () => client.openPullRequest(token, 'acme-corp/web', { ...pull, head: 'a b' }),
      () => client.openPullRequest(token, 'acme-corp/web', { ...pull, base: '@' }),
      () => client.openPullRequest(token, 'acme-corp/web', { ...pull, body: 'x'.repeat(4097) }),
      () => client.commits(token, 'acme-corp/web', 'main', 1),
      () => client.commits(token, 'acme-corp/web', `${commit}&page=9`, 1),
      () => client.commits(token, '../etc', commit, 1),
      () => client.commits(token, 'acme-corp/web', commit, 0),
      () => client.commits(token, 'acme-corp/web', commit, 1.5),
      () => client.pullRequestFrom(token, 'acme-corp/web', 'a..b', 'main'),
      () => client.pullRequestFrom(token, '../etc', 'shipkeep/config-1', 'main'),
      () => client.pullRequestFrom(token, 'acme-corp/web', 'shipkeep/config-1', 'main~1'),
      () => client.fastForwardBranch(token, 'acme-corp/web', 'shipkeep/x', 'HEAD'),
      () => client.fastForwardBranch(token, 'acme-corp/web', 'refs/../main', commit),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(calls).toEqual([]);
  });
});
