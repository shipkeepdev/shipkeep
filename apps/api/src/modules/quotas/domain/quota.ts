import { ConflictError, InvalidInputError, RateLimitedError } from '@shipkeep/domain';

/**
 * The quotas of an organization (ADR 0037, section 6), by the names the API and the operator's
 * command line give them: servers enrolled, bytes of images in the registry, log bytes a UTC day,
 * deployments an hour (rollbacks never count) and API requests a minute.
 */
export const ORGANIZATION_QUOTAS = [
  'servers',
  'registry',
  'logs',
  'deployments',
  'api_requests',
] as const;
export type OrganizationQuota = (typeof ORGANIZATION_QUOTAS)[number];

/**
 * What a refusal names: an organization's quota, or one of the abuse limits of ADR 0037, section
 * 7: the organizations an account owns, and those one client network creates in a day.
 */
export type QuotaName = OrganizationQuota | 'organizations_owned' | 'organizations_per_network';

/** A limit: a whole number, or null for none. */
export type Limit = number | null;
export type QuotaLimits = Readonly<Record<OrganizationQuota, Limit>>;
/** An organization's own limits: a quota left out keeps the installation's default. */
export type QuotaOverrides = Readonly<Partial<Record<OrganizationQuota, number>>>;

export const UNLIMITED: QuotaLimits = {
  servers: null,
  registry: null,
  logs: null,
  deployments: null,
  api_requests: null,
};

/** The organization's limits: its own override of a quota, or the installation's default. */
export function effectiveLimits(defaults: QuotaLimits, overrides: QuotaOverrides): QuotaLimits {
  const limits: Record<OrganizationQuota, Limit> = { ...defaults };
  for (const quota of ORGANIZATION_QUOTAS) {
    const own = overrides[quota];
    if (own !== undefined) limits[quota] = own;
  }
  return limits;
}

/**
 * Whether new work is refused: the usage has reached the limit. A count (servers, deployments,
 * organizations) stops exactly there; a measure (registry, logs) may pass it by the one push or
 * batch that was admitted below it. Nothing is ever refused without a limit.
 */
export function reached(used: number, limit: Limit): boolean {
  return limit !== null && used >= limit;
}

/** What is left before the limit, none once past it; null without a limit. */
export function remaining(used: number, limit: Limit): number | null {
  return limit === null ? null : Math.max(0, limit - used);
}

const COUNT_MAX = 1_000_000;
/** The bounds of each quota's override, the same as its setting's (config.schema.ts). */
const BOUNDS: Readonly<Record<OrganizationQuota, { min: number; max: number }>> = {
  servers: { min: 0, max: COUNT_MAX },
  registry: { min: 0, max: Number.MAX_SAFE_INTEGER },
  logs: { min: 0, max: Number.MAX_SAFE_INTEGER },
  deployments: { min: 0, max: COUNT_MAX },
  // An override never closes an organization's API to its own members.
  api_requests: { min: 1, max: COUNT_MAX },
};

/**
 * An override as the operator gives it: a whole number within the quota's bounds, or `default`
 * (null), which gives the organization the installation's limit again.
 */
export function overrideValue(quota: OrganizationQuota, value: unknown): number | null {
  if (!(ORGANIZATION_QUOTAS as readonly string[]).includes(quota))
    throw new InvalidInputError('quota_invalid', 'Not a quota of an organization.');
  if (value === 'default') return null;
  const bounds = BOUNDS[quota];
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  )
    throw new InvalidInputError(
      'quota_invalid',
      `The ${quota} quota is a whole number from ${String(bounds.min)} to ${String(bounds.max)}, or default.`,
    );
  return value;
}

/** An account's own limit on the organizations it owns: from 0, or `default` (null). */
export function ownedLimitValue(value: unknown): number | null {
  if (value === 'default') return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > COUNT_MAX)
    throw new InvalidInputError(
      'quota_invalid',
      `The organizations an account owns are a whole number from 0 to ${String(COUNT_MAX)}, or default.`,
    );
  return value;
}

/** Whose quota a refusal is: an organization's, or an account's (ADR 0037, section 7). */
export type QuotaSubject =
  | { readonly organizationId: string; readonly accountId?: never }
  | { readonly accountId: string; readonly organizationId?: never };

/** What the audit of a refusal records (`quota.exceeded`). */
export interface QuotaRefusal {
  readonly quota: QuotaName;
  readonly limit: number;
  /** The usage at the refusal, when it is a count or a measure. */
  readonly used?: number;
  readonly subject: QuotaSubject;
}

const MESSAGES: Readonly<Record<Exclude<QuotaName, 'logs' | 'api_requests'>, string>> = {
  servers:
    'The organization has reached its limit of {limit} servers. Remove a server before adding another.',
  registry:
    'The images of the organization fill its {limit} bytes of the registry. Deployments that build wait until image retention frees some; rollbacks still work.',
  deployments:
    'The organization has reached its limit of {limit} deployments an hour. Rollbacks still work.',
  organizations_owned: 'The account would own more organizations than its limit of {limit}.',
  organizations_per_network:
    'Too many organizations were created from this network today: {limit} at most.',
};

function message(quota: QuotaName, limit: number): string {
  const text =
    quota === 'logs' || quota === 'api_requests'
      ? `The organization has reached its ${quota} quota.`
      : MESSAGES[quota];
  return text.replace('{limit}', String(limit));
}

/**
 * New work refused at a quota (ADR 0037, section 6): `409 quota_exceeded` naming the quota, with
 * its limit and the usage. The subject goes to the audit only, never to the caller.
 */
export class QuotaExceededError extends ConflictError {
  readonly refusal: QuotaRefusal;

  constructor(quota: QuotaName, limit: number, used: number, subject: QuotaSubject) {
    super('quota_exceeded', message(quota, limit), { quota, limit, used });
    this.refusal = { quota, limit, used, subject };
  }
}

/** A rate of a quota refused: `429 rate_limited` naming it, with `Retry-After`. */
export class QuotaRateLimitedError extends RateLimitedError {
  readonly refusal: QuotaRefusal;

  constructor(quota: QuotaName, limit: number, retryAfterSeconds: number, subject: QuotaSubject) {
    super(
      quota === 'api_requests'
        ? `The organization has reached its limit of ${String(limit)} API requests a minute.`
        : message(quota, limit),
      retryAfterSeconds,
      { quota, limit },
    );
    this.refusal = { quota, limit, subject };
  }
}

/** Whether an error is a refusal at a quota, which the audit records once an hour. */
export function isQuotaRefusal(
  error: unknown,
): error is QuotaExceededError | QuotaRateLimitedError {
  return error instanceof QuotaExceededError || error instanceof QuotaRateLimitedError;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** The UTC hour that holds `now`. */
export function hourWindow(now: Date): { start: Date; end: Date } {
  const start = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  return { start: new Date(start), end: new Date(start + HOUR_MS) };
}

/** The UTC day that holds `now`. */
export function dayWindow(now: Date): { start: Date; end: Date } {
  const start = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  return { start: new Date(start), end: new Date(start + DAY_MS) };
}

/** `YYYY-MM-DD` of the UTC day that holds `now`. */
export function utcDay(now: Date): string {
  return dayWindow(now).start.toISOString().slice(0, 10);
}

const MINUTE_MS = 60_000;

/**
 * Requests counted per key and wall minute, in this process (ADR 0037: rates move to a shared
 * store when the API runs as several instances). A clock set back stays in the minute it counts.
 */
export class MinuteCounters {
  private readonly counts = new Map<string, { minute: number; hits: number }>();

  get size(): number {
    return this.counts.size;
  }

  /** Counts one request, unless the key has reached `limit` this minute; null counts only. */
  admit(
    key: string,
    limit: Limit,
    nowMs: number,
  ): { allowed: true; used: number } | { allowed: false; used: number; retryAfterSeconds: number } {
    const minute = Math.floor(nowMs / MINUTE_MS);
    let entry = this.counts.get(key);
    if (!entry || entry.minute < minute) {
      entry = { minute, hits: 0 };
      this.counts.set(key, entry);
    }
    if (limit !== null && entry.hits >= limit)
      return {
        allowed: false,
        used: entry.hits,
        retryAfterSeconds: Math.max(1, Math.ceil(((entry.minute + 1) * MINUTE_MS - nowMs) / 1000)),
      };
    entry.hits++;
    return { allowed: true, used: entry.hits };
  }

  /** The requests of the key this minute. */
  used(key: string, nowMs: number): number {
    const entry = this.counts.get(key);
    return entry && entry.minute >= Math.floor(nowMs / MINUTE_MS) ? entry.hits : 0;
  }

  /** Forgets the keys of past minutes. */
  sweep(nowMs: number): void {
    const minute = Math.floor(nowMs / MINUTE_MS);
    for (const [key, entry] of this.counts) if (entry.minute < minute) this.counts.delete(key);
  }
}
