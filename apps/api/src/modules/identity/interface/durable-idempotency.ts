import { SetMetadata } from '@nestjs/common';

export const DURABLE_IDEMPOTENCY = 'shipkeep:durable-idempotency';

/**
 * The command's change outside PostgreSQL is a durable operation (ADR 0036): with an
 * `Idempotency-Key`, the replay interceptor holds no transaction around it. It hands the command
 * the key (`IdentityRequest.durableReplay`), which the command binds to its operation; the
 * operation's end stores the answer a retry gets.
 */
export const DurableIdempotency = (): MethodDecorator & ClassDecorator =>
  SetMetadata(DURABLE_IDEMPOTENCY, true);
