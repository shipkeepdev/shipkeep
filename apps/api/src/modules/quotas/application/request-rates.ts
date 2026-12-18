import { Injectable } from '@nestjs/common';

import { MinuteCounters } from '../domain/quota';

import { QuotaLimits } from './quota-limits';

const SWEEP_MS = 60_000;

/**
 * API requests per organization and minute (ADR 0037, section 6), counted after authentication and
 * before the route, in this process: they move to a shared store when the API runs as several
 * instances. Requests are counted with no limit too, for the organization's usage.
 */
@Injectable()
export class RequestRates {
  private readonly counters = new MinuteCounters();
  private swept = 0;

  constructor(private readonly limits: QuotaLimits) {}

  /** Counts one request of the organization, unless it reached its limit this minute. */
  async admit(
    organizationId: string,
    nowMs = Date.now(),
  ): Promise<{ allowed: true } | { allowed: false; limit: number; retryAfterSeconds: number }> {
    if (nowMs - this.swept >= SWEEP_MS) {
      this.swept = nowMs;
      this.counters.sweep(nowMs);
    }
    const limit = (await this.limits.cached(organizationId, nowMs)).api_requests;
    const decision = this.counters.admit(organizationId, limit, nowMs);
    if (decision.allowed || limit === null) return { allowed: true };
    return { allowed: false, limit, retryAfterSeconds: decision.retryAfterSeconds };
  }

  /** The organization's requests this minute. */
  used(organizationId: string, nowMs = Date.now()): number {
    return this.counters.used(organizationId, nowMs);
  }
}
