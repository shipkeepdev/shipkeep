import { ServiceUnavailableException } from '@nestjs/common';
import { InvalidInputError, Secret } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import type { ServerOrder } from '../application/ports';

import { HetznerClient, type HetznerFetch } from './hetzner.client';

const key = new Secret('fakeHetznerKey'.repeat(5).slice(0, 64));
const ORDER = '0193f0a0-0000-7000-8000-000000000001';
const order: ServerOrder = {
  id: ORDER,
  name: 'web-1',
  type: 'cx33',
  place: 'nbg1',
  publicKeys: [7],
  firstBoot: '#!/bin/bash\ntrue\n',
};

function hetzner(answer: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: { method: string; path: string; init: RequestInit }[] = [];
  const send: HetznerFetch = async (address, init) => {
    const url = new URL(address);
    expect(url.origin).toBe('https://api.hetzner.cloud');
    expect(init.redirect).toBe('manual');
    calls.push({ method: init.method ?? '', path: url.pathname + url.search, init });
    return answer(url, init);
  };
  return { client: new HetznerClient(send), calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const error = (status: number, code: string) =>
  json(status, { error: { code, message: `the request held ${key.expose()}` } });
const server = (overrides: object = {}) => ({
  id: 42,
  labels: { 'shipkeep-order': ORDER },
  public_net: { ipv4: { ip: '203.0.113.24' }, ipv6: { ip: '2001:db8:c17::/64' } },
  ...overrides,
});

describe('a key of Hetzner', () => {
  it('is tried with a public key that cannot exist, so that nothing is created', async () => {
    const { client, calls } = hetzner(() => error(422, 'invalid_input'));
    expect(await client.tryKey(key)).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/ssh_keys' });
    expect(calls[0]?.init.body).toBe('{"name":"","public_key":""}');
    expect(new Headers(calls[0]?.init.headers).get('authorization')).toBe(`Bearer ${key.expose()}`);
  });

  it('is refused when it only reads, or when Hetzner does not know it', async () => {
    expect(await hetzner(() => error(403, 'forbidden')).client.tryKey(key)).toBe('key_reads_only');
    expect(await hetzner(() => error(401, 'unauthorized')).client.tryKey(key)).toBe('key_unknown');
  });

  it.each([['short'], [`${'a'.repeat(40)}\r\nx: y`], [`${'a'.repeat(63)}é`], ['a'.repeat(257)]])(
    'never leaves when it cannot be one: %j',
    async (value) => {
      const { client, calls } = hetzner(() => error(422, 'invalid_input'));
      expect(await client.tryKey(new Secret(value))).toBe('key_unknown');
      expect(calls).toHaveLength(0);
    },
  );

  it.each([[500], [429], [201], [302]])('is neither good nor bad after a %i', async (status) => {
    const { client } = hetzner(() => json(status, {}));
    await expect(client.tryKey(key)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('what Hetzner sells', () => {
  const type = (name: string) => ({
    name,
    cores: 4,
    memory: 8,
    disk: 80,
    cpu_type: 'shared',
    architecture: 'x86',
    prices: [{ location: 'nbg1', price_monthly: { net: '8.4900', gross: '10.1031' } }],
    locations: [{ name: 'nbg1', deprecation: null, available: true }],
  });
  const answers = (url: URL): Response => {
    const page = Number(url.searchParams.get('page'));
    if (url.pathname === '/v1/locations')
      return json(200, { locations: [{ name: 'nbg1', city: 'Nuremberg', country: 'DE' }] });
    if (url.pathname === '/v1/server_types')
      return json(200, {
        server_types: [type(`cx${String(page)}`)],
        meta: { pagination: { next_page: page + 1 } },
      });
    return json(200, {
      pricing: {
        currency: 'EUR',
        primary_ips: [
          {
            type: 'ipv4',
            prices: [{ location: 'nbg1', price_monthly: { net: '0.5000', gross: '0.5950' } }],
          },
        ],
      },
    });
  };

  it('is read page after page, and never without end', async () => {
    const { client, calls } = hetzner(answers);
    const { offers, currency } = await client.catalogue(key);
    expect(currency).toBe('EUR');
    expect(offers.map((offer) => offer.type)).toEqual(['cx1', 'cx2', 'cx3', 'cx4', 'cx5']);
    expect(offers[0]?.monthly).toEqual({ net: 899, gross: 1070 });
    expect(calls.filter((call) => call.path.startsWith('/v1/server_types'))).toHaveLength(5);
  });

  it('is unavailable as a whole when a part of it is', async () => {
    const { client } = hetzner((url) =>
      url.pathname === '/v1/pricing' ? new Response('<html>', { status: 200 }) : answers(url),
    );
    await expect(client.catalogue(key)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('is refused with a sentence of ours, that repeats nothing of the answer', async () => {
    const { client } = hetzner(() => error(401, 'unauthorized'));
    const refused = await client.catalogue(key).catch((failure: unknown) => failure);
    expect(refused).toMatchObject({ code: 'provider_key_unknown' });
    expect(String(refused)).not.toContain(key.expose());
  });

  it('does not take an answer without end', async () => {
    const { client } = hetzner(() => new Response('x'.repeat((2 << 20) + 1), { status: 200 }));
    await expect(client.publicKeys(key)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('an order', () => {
  it('is sent once, with its label and its first-boot script', async () => {
    const { client, calls } = hetzner(() =>
      json(201, { server: server(), root_password: 'fake-root-password' }),
    );
    expect(await client.order(key, order)).toEqual({
      outcome: 'ordered',
      server: { id: 42, orderId: ORDER, address: '203.0.113.24', network: '2001:db8:c17::/64' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/servers' });
    expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
      name: 'web-1',
      server_type: 'cx33',
      location: 'nbg1',
      image: 'ubuntu-24.04',
      ssh_keys: [7],
      user_data: '#!/bin/bash\ntrue\n',
      labels: { 'shipkeep-order': ORDER },
      start_after_create: true,
      public_net: { enable_ipv4: true, enable_ipv6: true },
    });
  });

  it('says why Hetzner refused it', async () => {
    const { client, calls } = hetzner(() => error(412, 'resource_unavailable'));
    expect(await client.order(key, order)).toEqual({ outcome: 'refused', reason: 'sold_out' });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['nobody answers', () => Promise.reject(new TypeError('fetch failed'))],
    ['the answer is cut', () => new Response('{"server":{"id":4', { status: 201 })],
    ['the answer has no server', () => json(201, {})],
    ['Hetzner fails', () => error(500, 'server_error')],
    ['a proxy gives up', () => new Response('<html>', { status: 504 })],
    ['the answer leads elsewhere', () => new Response(null, { status: 307 })],
  ])('is neither made nor refused when %s, and is not sent again', async (_, answer) => {
    const { client, calls } = hetzner(answer);
    expect(await client.order(key, order)).toEqual({ outcome: 'unknown' });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['an identifier that is not one', { id: 'x,!shipkeep-order' }],
    ['a script that is too long', { firstBoot: 'é'.repeat(16 * 1024 + 1) }],
  ])('does not leave with %s', async (_, overrides) => {
    const { client, calls } = hetzner(() => json(201, { server: server() }));
    await expect(client.order(key, { ...order, ...overrides })).rejects.toBeInstanceOf(
      InvalidInputError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe('the server of an order', () => {
  it('is found by its label', async () => {
    const { client, calls } = hetzner(() => json(200, { servers: [server()] }));
    expect(await client.findOrdered(key, ORDER)).toMatchObject({ id: 42, address: '203.0.113.24' });
    expect(calls[0]?.path).toBe(`/v1/servers?label_selector=shipkeep-order%3D${ORDER}`);
  });

  it('is not another server of the project, even when Hetzner gives it', async () => {
    const other = server({ labels: {} });
    expect(
      await hetzner(() => json(200, { servers: [other] })).client.findOrdered(key, ORDER),
    ).toBeUndefined();
    const { client, calls } = hetzner(() => json(200, { servers: [server()] }));
    expect(await client.findOrdered(key, `${ORDER},env=prod`)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('is deleted when both identifiers are its own', async () => {
    const { client, calls } = hetzner(() => json(200, { server: server() }));
    expect(await client.remove(key, 42, ORDER)).toBe('deleted');
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /v1/servers/42',
      'DELETE /v1/servers/42',
    ]);
  });

  it.each([
    ['has no label', server({ labels: {} })],
    ['is of another order', server({ labels: { 'shipkeep-order': ORDER.replace('1', '2') } })],
    ['is another one', server({ id: 43 })],
  ])('is not deleted when it %s', async (_, found) => {
    const { client, calls } = hetzner(() => json(200, { server: found }));
    expect(await client.remove(key, 42, ORDER)).toBe('not_ours');
    expect(calls.map(({ method }) => method)).toEqual(['GET']);
  });

  it('may be gone already', async () => {
    const { client } = hetzner(() => error(404, 'not_found'));
    expect(await client.remove(key, 42, ORDER)).toBe('absent');
    expect(await client.remove(key, -1, ORDER)).toBe('absent');
    expect(await client.remove(key, 1.5, ORDER)).toBe('absent');
    // Between the two requests, by somebody else.
    const raced = hetzner((_, init) =>
      init.method === 'DELETE' ? error(404, 'not_found') : json(200, { server: server() }),
    );
    expect(await raced.client.remove(key, 42, ORDER)).toBe('deleted');
  });

  it('is not said to be deleted when Hetzner refuses or fails', async () => {
    const locked = hetzner((_, init) =>
      init.method === 'DELETE' ? error(423, 'locked') : json(200, { server: server() }),
    );
    await expect(locked.client.remove(key, 42, ORDER)).rejects.toMatchObject({
      code: 'provider_busy',
    });
    const kept = hetzner((_, init) =>
      init.method === 'DELETE' ? error(423, 'protected') : json(200, { server: server() }),
    );
    await expect(kept.client.remove(key, 42, ORDER)).rejects.toMatchObject({
      code: 'provider_protected',
    });
    const down = hetzner(() => json(503, {}));
    await expect(down.client.remove(key, 42, ORDER)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
