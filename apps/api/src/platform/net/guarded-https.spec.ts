import type { LookupAddress } from 'node:dns';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { localhostTls } from '../../testing/localhost-tls';

import {
  assertGuardedUrl,
  type GuardedFailure,
  GuardedHttps,
  GuardedHttpsError,
  guardedLookup,
  type Resolver,
} from './guarded-https';

const resolvesTo =
  (...addresses: LookupAddress[]): Resolver =>
  (_host, _options, callback) => {
    callback(null, addresses);
  };

function lookupWith(addresses: LookupAddress[], all: boolean) {
  const lookup = guardedLookup({ resolve: resolvesTo(...addresses) });
  return new Promise<{ error: Error | null; result: unknown }>((resolve) => {
    lookup('registry.example.com', { all }, (error, address, family) => {
      resolve({ error, result: all ? address : [address, family] });
    });
  });
}

describe('guardedLookup', () => {
  it('passes public addresses in both callback forms', async () => {
    const addresses = [
      { address: '140.82.112.33', family: 4 },
      { address: '2606:4700::6810:84e5', family: 6 },
    ];
    expect(await lookupWith(addresses, true)).toEqual({ error: null, result: addresses });
    expect(await lookupWith(addresses, false)).toEqual({
      error: null,
      result: ['140.82.112.33', 4],
    });
  });

  it('refuses a host when any address is internal, or when there is none', async () => {
    for (const addresses of [
      [{ address: '169.254.169.254', family: 4 }],
      [
        { address: '140.82.112.33', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
      [{ address: '::1', family: 6 }],
      [],
    ]) {
      const { error } = await lookupWith(addresses, true);
      expect(error).toBeInstanceOf(GuardedHttpsError);
      expect(error).toMatchObject({ failure: 'address' });
    }
  });

  it('forwards resolver errors', async () => {
    const failure = Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    const lookup = guardedLookup({
      resolve: (_host, _options, callback) => {
        callback(failure, []);
      },
    });
    const error = await new Promise((resolve) => {
      lookup('missing.example.com', { all: true }, resolve);
    });
    expect(error).toBe(failure);
  });
});

describe('assertGuardedUrl', () => {
  it('accepts plain https URLs to names and public addresses', () => {
    for (const url of [
      'https://ghcr.io/v2/acme/app/manifests/1',
      'https://registry.example.com:5000/v2/',
      'https://140.82.112.33/token',
      'https://[2606:4700::6810:84e5]/token',
    ])
      expect(() => {
        assertGuardedUrl(new URL(url));
      }).not.toThrow();
  });

  it('refuses other schemes, credentials and internal IP literals', () => {
    for (const [url, failure] of [
      ['http://ghcr.io/v2/', 'url'],
      ['file:///etc/passwd', 'url'],
      ['https://user:secret@ghcr.io/v2/', 'url'],
      ['https://127.0.0.1/v2/', 'address'],
      ['https://169.254.169.254/latest/meta-data/', 'address'],
      ['https://[::1]/v2/', 'address'],
      ['https://[::ffff:10.0.0.1]/v2/', 'address'],
      ['https://0x7f000001/v2/', 'address'],
      ['https://2130706433/v2/', 'address'],
    ] as const)
      expect(() => {
        assertGuardedUrl(new URL(url));
      }, url).toThrow(expect.objectContaining({ failure }));
  });
});

describe('GuardedHttps', () => {
  const loopback = { address: '127.0.0.1', family: 4 };
  let server: Server;
  let ca: string;
  let base: string;
  let handler: (request: IncomingMessage, response: ServerResponse) => void;

  beforeAll(async () => {
    const tls = await localhostTls();
    ca = tls.cert;
    server = createServer(tls, (request, response) => {
      handler(request, response);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    base = `https://localhost:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  /** A client that may reach the test server, and nothing else a guard would refuse. */
  const client = (options: ConstructorParameters<typeof GuardedHttps>[0] = {}) =>
    new GuardedHttps({
      allows: (address) => address === '127.0.0.1',
      resolve: resolvesTo(loopback),
      ca,
      ...options,
    });
  const failure = async (work: Promise<unknown>): Promise<GuardedFailure | undefined> => {
    const error: unknown = await work.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    // Fixed words only: neither the host nor what the peer or the system said.
    expect(String(error)).not.toMatch(/localhost|127\.0\.0\.1|ECONN|self-signed|secret/);
    return error instanceof GuardedHttpsError ? error.failure : undefined;
  };

  it('sends a body and returns the status, the headers and the body', async () => {
    const received: { method?: string; url?: string; body: string }[] = [];
    handler = (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          method: request.method,
          url: request.url,
          body: Buffer.concat(chunks).toString(),
        });
        response.writeHead(201, { etag: '"1"' }).end('stored');
      });
    };
    const answer = await client().request(new URL(`${base}/bucket/key?partNumber=1`), {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain' },
      body: Buffer.from('hello'),
    });
    expect(received).toEqual([{ method: 'PUT', url: '/bucket/key?partNumber=1', body: 'hello' }]);
    expect(answer).toMatchObject({ status: 201, headers: { etag: '"1"' } });
    expect(answer.body.toString()).toBe('stored');
  });

  it('never follows a redirect', async () => {
    let requests = 0;
    handler = (_request, response) => {
      requests += 1;
      response.writeHead(307, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    };
    const answer = await client().request(new URL(base), { method: 'GET', headers: {} });
    expect(answer.status).toBe(307);
    expect(requests).toBe(1);
  });

  it('checks the address again at every connection, so a name cannot be rebound', async () => {
    handler = (_request, response) => {
      response.end('ok');
    };
    const answers = [[loopback], [{ address: '10.0.0.5', family: 4 }]];
    const rebound = client({
      resolve: (_host, _options, callback) => {
        callback(null, answers.shift() ?? []);
      },
    });
    const get = () => rebound.request(new URL(base), { method: 'GET', headers: {} });
    expect((await get()).status).toBe(200);
    expect(await failure(get())).toBe('address');
    // The default policy refuses the loopback itself.
    const strict = new GuardedHttps({ resolve: resolvesTo(loopback), ca });
    expect(await failure(strict.request(new URL(base), { method: 'GET', headers: {} }))).toBe(
      'address',
    );
  });

  it('bounds the size and the time of an answer', async () => {
    handler = (_request, response) => {
      response.write('x'.repeat(600));
      response.end('x'.repeat(600));
    };
    const limits = { timeoutMs: 200, maxBodyBytes: 1000 };
    const get = (init: { signal?: AbortSignal } = {}) =>
      client({ limits }).request(new URL(base), { method: 'GET', headers: {}, ...init });
    expect(await failure(get())).toBe('size');
    // Headers then a trickle: the time covers the whole answer, not its first byte.
    let drip: NodeJS.Timeout | undefined;
    handler = (_request, response) => {
      response.writeHead(200);
      drip = setInterval(() => response.write('.'), 20);
      response.on('close', () => {
        clearInterval(drip);
      });
    };
    expect(await failure(get())).toBe('timeout');
    // So does the caller's own deadline.
    expect(await failure(get({ signal: AbortSignal.timeout(50) }))).toBe('timeout');
  });

  it('tells a certificate it does not trust from a host that does not answer', async () => {
    handler = (_request, response) => {
      response.end('ok');
    };
    const get = (guarded: GuardedHttps, url: string) =>
      failure(guarded.request(new URL(url), { method: 'GET', headers: {} }));
    expect(await get(client({ ca: undefined }), base)).toBe('certificate');
    // The right server under another name.
    expect(await get(client(), base.replace('localhost', 'storage.example.com'))).toBe(
      'certificate',
    );
    expect(await get(client(), 'https://localhost:9')).toBe('unreachable');
    expect(
      await get(
        client({
          resolve: (_host, _options, callback) => {
            callback(Object.assign(new Error('secret detail'), { code: 'ENOTFOUND' }), []);
          },
        }),
        base,
      ),
    ).toBe('unreachable');
  });
});
