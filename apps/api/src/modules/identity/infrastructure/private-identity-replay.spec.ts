import { createHash } from 'node:crypto';

import { Secret } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';

import type { EnvelopeService } from '../../../platform/crypto/envelope.service';
import type { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';

import { PrivateIdentityReplay } from './private-identity-replay';

const id = () => uuidv7();
const route = (application = id()) =>
  `organizations/${id()}/projects/${id()}/environments/${id()}/applications/${application}/repository-config/changes`;

describe("a durable command's idempotency key (ADR 0036, #600)", () => {
  // No transaction and no storage: neither is ever touched.
  const replays = new PrivateIdentityReplay(
    undefined as unknown as PrismaUnitOfWork,
    undefined as unknown as EnvelopeService,
  );
  const body = new Secret('{"config":{"name":"web"},"userId":"user-1"}');

  it('binds the key to its route and the request to its digest, never keeping either itself', () => {
    const key = uuidv7();
    const where = route();
    const held = replays.durable(where, key, body);
    expect(held).toEqual({
      key: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      request: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      replayed: false,
    });
    expect(JSON.stringify(held)).not.toContain(key);
    expect(JSON.stringify(held)).not.toContain('user-1');
    // The same key and request give the same digests; another route or request does not.
    expect(replays.durable(where, key, body)).toEqual(held);
    expect(replays.durable(route(), key, body).key).not.toBe(held.key);
    expect(replays.durable(where, key, new Secret('{"config":{}}')).request).not.toBe(held.request);
  });

  it("lets nobody who reads the digest check a guess of the request's secrets (ADR 0039)", () => {
    const where = `organizations/${id()}/repository-applications`;
    const request = new Secret('{"body":{"secrets":[{"name":"PIN","value":"1234"}]}}');
    const held = replays.durable(where, uuidv7(), request);
    expect(held.request).not.toBe(createHash('sha256').update(request.expose()).digest('hex'));
    // Another key gives another digest: nothing but the key, never kept, ties it to the request.
    expect(replays.durable(where, uuidv7(), request).request).not.toBe(held.request);
  });

  it('refuses a key, a route or a request it would not keep', () => {
    for (const [where, key, request] of [
      [route(), 'not-a-uuid', body],
      [route(), uuidv7().toUpperCase(), body],
      [route(), `${uuidv7()}\n`, body],
      ['organizations/x/../../auth/login', uuidv7(), body],
      [`${route()}/../delete`, uuidv7(), body],
      [route(), uuidv7(), new Secret('x'.repeat(32769))],
    ] as const)
      expect(() => replays.durable(where, key, request)).toThrow(
        expect.objectContaining({ code: 'invalid_idempotency_key' }) as Error,
      );
  });
});
