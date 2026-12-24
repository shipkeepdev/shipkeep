import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppConfig } from '../../../platform/config/app-config';
import type { RegistryTokenKeyProvider } from '../../fleet/application/ports';

import { DistributionStorage } from './distribution-storage';

const REPOSITORY = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa/0190f5a8-7b1c-7e2d-8f3a-0000000000ab';

const keys: RegistryTokenKeyProvider = {
  registryKey: () => Promise.resolve({ keyId: 'kid', jwk: {} } as never),
  signRegistryToken: () => Promise.resolve(new Uint8Array(64)),
};
const config = { get: () => 'http://registry:5000/' } as unknown as AppConfig;

/** The calls made, and their tokens' access claims. */
function fake(answer: (url: URL, init: RequestInit) => Response, signing = keys) {
  const calls: { method: string; url: URL; access: unknown }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const token = ((init.headers as Record<string, string>)['authorization'] ?? '').slice(7);
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as {
      access: unknown;
      sub: string;
      aud: string;
    };
    calls.push({ method: String(init.method), url, access: claims.access });
    expect(claims.sub).toBe('shipkeep-retention');
    expect(claims.aud).toBe('cp.example.com');
    return Promise.resolve(answer(url, init));
  });
  return { storage: new DistributionStorage(config, signing, 'cp.example.com'), calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('the registry as retention reads it (ADR 0030)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists the catalog with a catalog token, and a repository with pull and delete on it only', async () => {
    const { storage, calls } = fake((url) =>
      url.pathname === '/v2/_catalog'
        ? json({ repositories: [REPOSITORY, 7] })
        : json({ tags: url.searchParams.has('last') ? [] : ['1', '../x', '2'] }),
    );
    expect(await storage.repositories(undefined, 100)).toEqual([REPOSITORY]);
    expect(calls[0]?.url.search).toBe('?n=100');
    expect(calls[0]?.access).toEqual([{ type: 'registry', name: 'catalog', actions: ['*'] }]);
    expect(await storage.tags(REPOSITORY)).toEqual(['1', '2']);
    expect(calls[1]?.access).toEqual([
      { type: 'repository', name: REPOSITORY, actions: ['pull', 'delete'] },
    ]);
  });

  it('reads every page of tags, past a short one, to the empty one', async () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => `t${String(from + index).padStart(5, '0')}`);
    const { storage, calls } = fake((url) => {
      const last = url.searchParams.get('last');
      if (last === null) return json({ tags: page(0, 1000) });
      if (last === 't00999') return json({ tags: page(1000, 3) });
      return json({ tags: [] });
    });
    const tags = await storage.tags(REPOSITORY);
    expect(tags).toHaveLength(1003);
    expect(calls.map((call) => call.url.searchParams.get('last'))).toEqual([
      null,
      't00999',
      't01002',
    ]);
  });

  it('refuses a tag list longer than it reads, and takes one of exactly that length', async () => {
    const page = (from: number) =>
      Array.from({ length: 1000 }, (_, index) => `t${String(from + index).padStart(5, '0')}`);
    const answer = (pages: number) => (url: URL) => {
      const last = url.searchParams.get('last');
      const from = last === null ? 0 : Number(last.slice(1)) + 1;
      return json({ tags: from < pages * 1000 ? page(from) : [] });
    };
    expect(await fake(answer(10)).storage.tags(REPOSITORY)).toHaveLength(10_000);
    vi.restoreAllMocks();
    await expect(fake(answer(11)).storage.tags(REPOSITORY)).rejects.toThrow('too many tags');
  });

  it('stops on a registry that answers the same page again', async () => {
    const { storage } = fake(() => json({ tags: ['1', '2'] }));
    await expect(storage.tags(REPOSITORY)).rejects.toThrow('repeated a page');
  });

  it('reads a manifest by tag or digest with a pull-only token, asking for every image type (ADR 0037)', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    const accepts: (string | undefined)[] = [];
    const { storage, calls } = fake((url, init) => {
      accepts.push((init.headers as Record<string, string>)['accept']);
      return url.pathname.endsWith('/manifests/gone')
        ? new Response(null, { status: 404 })
        : json({ schemaVersion: 2, layers: [] });
    });
    expect(await storage.manifest(REPOSITORY, '7')).toEqual({ schemaVersion: 2, layers: [] });
    expect(await storage.manifest(REPOSITORY, digest)).toEqual({ schemaVersion: 2, layers: [] });
    expect(await storage.manifest(REPOSITORY, 'gone')).toBeUndefined();
    expect(calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      `GET /v2/${REPOSITORY}/manifests/7`,
      `GET /v2/${REPOSITORY}/manifests/${digest}`,
      `GET /v2/${REPOSITORY}/manifests/gone`,
    ]);
    expect(calls[0]?.access).toEqual([{ type: 'repository', name: REPOSITORY, actions: ['pull'] }]);
    expect(accepts[0]).toContain('application/vnd.oci.image.index.v1+json');
    expect(accepts[0]).toContain('application/vnd.docker.distribution.manifest.v2+json');
  });

  /** A registry that holds one manifest by its digest, and `tags`, and takes a manifest put. */
  function holding(tags: Record<string, string | undefined>, put = 201) {
    const manifest = JSON.stringify({ schemaVersion: 2, layers: [{ size: 1 }] });
    const digest = `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
    const type = 'application/vnd.oci.image.manifest.v1+json';
    const puts: { path: string; body: unknown; type: string | undefined }[] = [];
    const { storage, calls } = fake((url, init) => {
      const reference = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
      if (init.method === 'PUT') {
        const headers = init.headers as Record<string, string>;
        puts.push({ path: url.pathname, body: init.body, type: headers['content-type'] });
        return new Response(null, { status: put });
      }
      const body = reference === digest ? manifest : tags[reference];
      return body === undefined
        ? new Response(null, { status: 404 })
        : new Response(body, { headers: { 'content-type': type } });
    });
    return { storage, calls, puts, manifest, digest, type };
  }

  // #888: the registry's garbage collection deletes a manifest that no tag names.
  it('leaves a tag that names its manifest, with a pull-only token', async () => {
    const tags: Record<string, string> = {};
    const { storage, calls, puts, manifest, digest } = holding(tags);
    tags['7'] = manifest;
    expect(await storage.keepTag(REPOSITORY, '7', digest)).toBe('kept');
    expect(puts).toEqual([]);
    expect(calls.map((call) => call.access)).toEqual([
      [{ type: 'repository', name: REPOSITORY, actions: ['pull'] }],
    ]);
  });

  it('names a manifest again under a tag that is gone, byte for byte, or that names another', async () => {
    const before: Record<string, string>[] = [{}, { '7': '{"schemaVersion":2,"layers":[]}' }];
    for (const tags of before) {
      const { storage, calls, puts, manifest, digest, type } = holding(tags);
      expect(await storage.keepTag(REPOSITORY, '7', digest)).toBe('restored');
      expect(puts).toEqual([{ path: `/v2/${REPOSITORY}/manifests/7`, body: manifest, type }]);
      expect(calls.at(-1)?.access).toEqual([
        { type: 'repository', name: REPOSITORY, actions: ['pull', 'push'] },
      ]);
      vi.restoreAllMocks();
    }
  });

  it('cannot keep a manifest that is gone, or that a read-only registry is collecting', async () => {
    const absent = `sha256:${'a'.repeat(64)}`;
    const gone = holding({});
    expect(await gone.storage.keepTag(REPOSITORY, '7', absent)).toBe('gone');
    expect(gone.puts).toEqual([]);
    vi.restoreAllMocks();
    const collecting = holding({}, 405);
    expect(await collecting.storage.keepTag(REPOSITORY, '7', collecting.digest)).toBe('gone');
    vi.restoreAllMocks();
    // Any other answer says nothing of the image.
    const failing = holding({}, 503);
    await expect(failing.storage.keepTag(REPOSITORY, '7', failing.digest)).rejects.toThrow(
      'the registry answered 503',
    );
  });

  it('puts back only the manifest the digest names, of a type it knows', async () => {
    const digest = `sha256:${'b'.repeat(64)}`;
    const { storage, calls } = fake((url) =>
      url.pathname.endsWith('/manifests/7')
        ? new Response(null, { status: 404 })
        : json({ schemaVersion: 2 }),
    );
    await expect(storage.keepTag(REPOSITORY, '7', digest)).rejects.toThrow('another manifest');
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
    vi.restoreAllMocks();
    const checked = fake(() => json({}));
    for (const [tag, named] of [
      ['../7', digest],
      ['', digest],
      ['7', '7'],
      ['7', 'sha256:../x'],
    ] as const)
      await expect(checked.storage.keepTag(REPOSITORY, tag, named)).rejects.toThrow(
        'not a reference',
      );
    await expect(checked.storage.keepTag('../etc', '7', digest)).rejects.toThrow(
      'not a repository',
    );
    expect(checked.calls).toEqual([]);
  });

  it('puts no unchecked repository or reference in a URL', async () => {
    const { storage, calls } = fake(() => json({}));
    for (const reference of [
      '../../_catalog',
      'sha256:../x',
      `sha256:${'A'.repeat(64)}`,
      '7?n=1',
      '7#x',
      '',
      'x'.repeat(129),
    ])
      await expect(storage.manifest(REPOSITORY, reference), reference).rejects.toThrow(
        'not a reference',
      );
    for (const repository of ['../etc', 'UPPER/case', `${REPOSITORY}/../x`, ''])
      await expect(storage.manifest(repository, '7'), repository).rejects.toThrow(
        'not a repository',
      );
    expect(calls).toEqual([]);
  });

  it('deletes one tag, never a manifest, and takes 404 as gone', async () => {
    const { storage, calls } = fake(
      (url) => new Response(null, { status: url.pathname.endsWith('/manifests/gone') ? 404 : 202 }),
    );
    expect(await storage.deleteTag(REPOSITORY, '7')).toBe(true);
    expect(await storage.deleteTag(REPOSITORY, 'gone')).toBe(false);
    expect(calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      `DELETE /v2/${REPOSITORY}/manifests/7`,
      `DELETE /v2/${REPOSITORY}/manifests/gone`,
    ]);
    expect(calls[0]?.access).toEqual([
      { type: 'repository', name: REPOSITORY, actions: ['pull', 'delete'] },
    ]);
  });

  it('sends no deletion once the claim it runs under ran out while its token was made (CodeRabbit on #690)', async () => {
    let open = true;
    const { storage, calls } = fake(() => new Response(null, { status: 202 }), {
      ...keys,
      // Signing takes until past the deadline.
      signRegistryToken: () => {
        open = false;
        return Promise.resolve(new Uint8Array(64));
      },
    });
    const fence = { inTime: () => open, signal: new AbortController().signal };
    await expect(storage.deleteTag(REPOSITORY, '7', fence)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('stops waiting for its token at the deadline, and sends nothing (CodeRabbit on #690)', async () => {
    const { storage, calls } = fake(() => new Response(null, { status: 202 }), {
      ...keys,
      signRegistryToken: () => new Promise<Uint8Array>(() => undefined),
    });
    const deadline = new AbortController();
    const pending = storage.deleteTag(REPOSITORY, '7', {
      inTime: () => true,
      signal: deadline.signal,
    });
    deadline.abort();
    const outcome = await Promise.race([
      pending.then(
        () => 'sent',
        () => 'stopped',
      ),
      new Promise((resolve) => {
        setTimeout(() => {
          resolve('still waiting');
        }, 100);
      }),
    ]);
    expect(outcome).toBe('stopped');
    expect(calls).toEqual([]);
  });

  it('stops a read under a claim when its fence closes (CodeRabbit on #690)', async () => {
    const deadline = new AbortController();
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init = {}) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        }),
    );
    const storage = new DistributionStorage(config, keys, 'cp.example.com');
    const reading = storage.tags(REPOSITORY, { inTime: () => true, signal: deadline.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    deadline.abort();
    const outcome = await Promise.race([
      reading.then(
        () => 'read',
        () => 'stopped',
      ),
      new Promise((resolve) => {
        setTimeout(() => {
          resolve('still waiting');
        }, 100);
      }),
    ]);
    expect(outcome).toBe('stopped');
  });

  it('deletes under a claim whose token came in time', async () => {
    const { storage, calls } = fake(() => new Response(null, { status: 202 }));
    const fence = { inTime: () => true, signal: new AbortController().signal };
    expect(await storage.deleteTag(REPOSITORY, '7', fence)).toBe(true);
    expect(calls.map((call) => call.method)).toEqual(['DELETE']);
  });

  it('refuses a name or tag it could not have read, before any call', async () => {
    const { storage, calls } = fake(() => json({}));
    for (const attempt of [
      () => storage.tags('../v2/_catalog'),
      () => storage.tags('Upper/Case'),
      () => storage.deleteTag(REPOSITORY, 'a/../b'),
      () => storage.deleteTag(REPOSITORY, '-flag'),
      () => storage.deleteTag(REPOSITORY, `sha256:${'b'.repeat(64)}`),
      () => storage.deleteTag(`${REPOSITORY}?x=1`, '1'),
    ])
      await expect(attempt()).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("throws on any other answer, without the registry's text", async () => {
    const { storage } = fake(() => new Response('internal detail', { status: 500 }));
    const error = await storage.tags(REPOSITORY).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('internal detail');
  });
});
