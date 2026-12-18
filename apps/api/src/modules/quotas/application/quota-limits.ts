import { Inject, Injectable } from '@nestjs/common';

import { effectiveLimits, type QuotaLimits as Limits } from '../domain/quota';

import {
  QUOTA_DEFAULTS,
  QUOTA_STORE,
  QUOTA_TRANSACTION,
  type QuotaDefaults,
  type QuotaStore,
  type QuotaTransaction,
} from './ports';

/** How long the limits read for a request or a log batch are kept: an override applies within it. */
export const LIMITS_CACHE_MS = 60_000;
/** Organizations whose limits are kept at most; past it, those that expired are forgotten first. */
const MAX_CACHED = 10_000;

/**
 * An organization's limits (ADR 0037, section 6): its own override of each quota, or the
 * installation's default. A check that admits work reads them in its own transaction; what runs on
 * every request or log batch reads them at most once a minute per organization.
 */
@Injectable()
export class QuotaLimits {
  private readonly cache = new Map<string, { limits: Limits; until: number }>();

  constructor(
    @Inject(QUOTA_DEFAULTS) private readonly defaults: QuotaDefaults,
    @Inject(QUOTA_STORE) private readonly store: QuotaStore,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
  ) {}

  /** The installation's limits of an organization, before any override. */
  get installation(): Limits {
    return this.defaults.organization;
  }

  /** Under the organization's `runTenant`: its limits as stored now. */
  async current(organizationId: string, nowMs = Date.now()): Promise<Limits> {
    const limits = effectiveLimits(
      this.defaults.organization,
      await this.store.overrides(organizationId),
    );
    this.keep(organizationId, limits, nowMs);
    return limits;
  }

  /** Outside any transaction: the limits, read again once they are a minute old. */
  async cached(organizationId: string, nowMs = Date.now()): Promise<Limits> {
    const kept = this.cache.get(organizationId);
    if (kept && kept.until > nowMs) return kept.limits;
    return this.transaction.runTenant(organizationId, () => this.current(organizationId, nowMs));
  }

  /** An override changed: the next read takes it. */
  forget(organizationId: string): void {
    this.cache.delete(organizationId);
  }

  private keep(organizationId: string, limits: Limits, nowMs: number): void {
    if (this.cache.size >= MAX_CACHED && !this.cache.has(organizationId)) {
      for (const [id, kept] of this.cache) if (kept.until <= nowMs) this.cache.delete(id);
      // Still full: the oldest entry goes, the map keeping insertion order.
      if (this.cache.size >= MAX_CACHED) {
        const oldest = this.cache.keys().next();
        if (!oldest.done) this.cache.delete(oldest.value);
      }
    }
    this.cache.delete(organizationId);
    this.cache.set(organizationId, { limits, until: nowMs + LIMITS_CACHE_MS });
  }
}
