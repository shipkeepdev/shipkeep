import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { HttpException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConflictError, InvalidInputError, isDomainError, Secret } from '@shipkeep/domain';
import { z } from 'zod';

import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { DurableReplay } from '../application/durable-replay';
import { resourceReplayRoute } from './resource-replay-route';

import { BoundedConcurrency } from './bounded-concurrency';

export const IDEMPOTENCY_KEY_PATTERN =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[47][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const snapshotSchema = z
  .object({ request: z.string().max(32768), response: z.string().max(32768) })
  .strict();
const SCOPE = 'identity:replay';
const TTL_MS = 300000;
// Each replayed command holds one pooled connection for its whole duration, including password
// hashing queued behind PasswordHasher. The pg pool defaults to 10 connections: admit at most three
// replay transactions so anonymous retries can never starve session checks and other requests.
// Waiting callers hold no connection; beyond the queue they fail fast with 503.
const MAX_ACTIVE_REPLAYS = 3;
const MAX_QUEUED_REPLAYS = 32;
const TOKEN_ROUTE =
  /^api-tokens(?:\/[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\/revoke)?$/;

/**
 * The command, audit and encrypted retry result commit together across API instances. A command
 * whose change outside PostgreSQL is a durable operation runs outside any transaction instead
 * (`durable`): its key is bound to its operation, whose result is the answer (ADR 0036).
 */
@Injectable()
export class PrivateIdentityReplay {
  readonly #limit = new BoundedConcurrency(
    MAX_ACTIVE_REPLAYS,
    MAX_QUEUED_REPLAYS,
    'Request retry storage temporarily unavailable.',
  );

  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async execute(
    route: string,
    key: string,
    request: Secret,
    operation: () => Promise<Secret>,
    now = new Date(),
  ): Promise<{ response: Secret; replayed: boolean }> {
    const keyHash = replayKey(route, key, request);
    const lock = keyLock(keyHash);
    try {
      return await this.#limit.run(() =>
        this.database.run(async () => {
          // A hash collision only serializes independent requests; the full hash identifies rows.
          await this.database.client.$queryRaw`SELECT pg_advisory_xact_lock(${lock})::text`;
          const prior = await this.database.client.identityReplay.findUnique({
            where: { keyHash },
          });
          if (prior && prior.expiresAt > now) {
            const plaintext = await this.envelope.decryptFor(
              SCOPE,
              keyHash,
              Buffer.from(prior.ciphertext),
            );
            try {
              const snapshot = snapshotSchema.parse(
                JSON.parse(plaintext.toString('utf8')) as unknown,
              );
              if (
                !timingSafeEqual(
                  createHash('sha256').update(snapshot.request).digest(),
                  createHash('sha256').update(request.expose()).digest(),
                )
              )
                throw new ConflictError(
                  'idempotency_key_reused',
                  'The idempotency key belongs to a different request.',
                );
              return { response: new Secret(snapshot.response), replayed: true };
            } finally {
              plaintext.fill(0);
            }
          }
          const response = await operation();
          const snapshot = snapshotSchema.parse({
            request: request.expose(),
            response: response.expose(),
          });
          const plaintext = Buffer.from(JSON.stringify(snapshot));
          try {
            const ciphertext = new Uint8Array(
              await this.envelope.encryptFor(SCOPE, keyHash, plaintext),
            );
            const data = {
              ciphertext,
              createdAt: now,
              expiresAt: new Date(now.getTime() + TTL_MS),
            };
            await this.database.client.identityReplay.upsert({
              where: { keyHash },
              create: { keyHash, ...data },
              update: data,
            });
          } finally {
            plaintext.fill(0);
          }
          await this.database.client.$executeRaw`
          DELETE FROM identity_replays WHERE key_hash IN (
            SELECT key_hash FROM identity_replays WHERE expires_at <= ${now}
            ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED
          )`;
          return { response, replayed: false };
        }),
      );
    } catch (error: unknown) {
      if (isDomainError(error) || error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('Request retry storage temporarily unavailable.');
    }
  }

  /**
   * A durable command's key (ADR 0036): no transaction, nothing stored here. The command binds the
   * key's digest, with the request's, to the operation it records; a retry finds that operation,
   * and its result once completed.
   */
  durable(route: string, key: string, request: Secret): DurableReplay {
    return {
      key: replayKey(route, key, request),
      // Keyed with the key itself, which nothing keeps: the digest stays 30 days beside the
      // operation, and a request can hold a secret (ADR 0039). Alone, it lets nobody check a guess.
      request: createHmac('sha256', key).update(request.expose()).digest('hex'),
      replayed: false,
    };
  }
}

/** The key's digest, once the key, the route and the request's size are checked. */
function replayKey(route: string, key: string, request: Secret): string {
  if (
    !IDEMPOTENCY_KEY_PATTERN.test(key) ||
    (!/^auth\/[a-z/-]{1,64}$/.test(route) &&
      !TOKEN_ROUTE.test(route) &&
      !resourceReplayRoute(route)) ||
    request.expose().length > 32768
  )
    throw new InvalidInputError(
      'invalid_idempotency_key',
      'A lowercase UUIDv4 or UUIDv7 idempotency key is required.',
    );
  return createHash('sha256').update(`shipkeep:replay:${route}:${key}`).digest('hex');
}

/** A hash collision only serializes independent requests; the full hash identifies rows. */
function keyLock(keyHash: string): bigint {
  return BigInt.asIntN(64, BigInt(`0x${keyHash.slice(0, 16)}`));
}
