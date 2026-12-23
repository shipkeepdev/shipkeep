import { Injectable } from '@nestjs/common';
import { RateLimitedError } from '@shipkeep/domain';

import { MinuteCounters } from '../../quotas/domain/quota';

/** Readings of repositories a minute, for each organization (ADR 0039). */
const READINGS = 10;

/**
 * Bounds how often an organization has a repository looked at: each look is up to 30 calls to
 * GitHub. Counted in this process, as the requests of an organization are (ADR 0037, section 6).
 */
@Injectable()
export class RepositoryReadings {
  private readonly counters = new MinuteCounters();

  admit(organizationId: string, now: number): void {
    this.counters.sweep(now);
    const decision = this.counters.admit(organizationId, READINGS, now);
    if (!decision.allowed)
      throw new RateLimitedError(
        'Too many repositories were read this minute. Try again in a moment.',
        decision.retryAfterSeconds,
      );
  }
}
