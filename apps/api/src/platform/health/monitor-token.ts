import { createHash, timingSafeEqual } from 'node:crypto';

import type { Secret } from '@shipkeep/domain';

/** What a request may do with the components' health: nothing exists, it is refused, or it reads. */
export type MonitorAccess = 'off' | 'refused' | 'granted';

/** One bearer token, its scheme in any case, and nothing around it (RFC 6750, 2.1). */
const BEARER = /^Bearer ([A-Za-z0-9._~+/=-]{1,256})$/i;

/**
 * The token an external monitor sends to read the components' health (ADR 0037,
 * `SHIPKEEP_MONITOR_TOKEN`). Only its SHA-256 digest is kept, and digests are compared in constant
 * time: the time of an answer tells neither a character nor the length of the token.
 */
export class MonitorToken {
  readonly #digest: Buffer | undefined;

  constructor(token: Secret | undefined) {
    this.#digest = token === undefined ? undefined : digest(token.expose());
  }

  /** `authorization` holds every Authorization header of the request, in order. */
  access(authorization: readonly string[]): MonitorAccess {
    if (this.#digest === undefined) return 'off';
    // Exactly one header: a proxy and the API could disagree on which of two counts.
    if (authorization.length !== 1) return 'refused';
    const given = BEARER.exec(authorization[0] ?? '')?.[1];
    if (given === undefined) return 'refused';
    return timingSafeEqual(digest(given), this.#digest) ? 'granted' : 'refused';
  }

  toJSON(): string {
    return 'MonitorToken';
  }

  toString(): string {
    return 'MonitorToken';
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}
