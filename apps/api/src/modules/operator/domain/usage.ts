import type { SuspensionReason } from '@shipkeep/domain';

import {
  ORGANIZATION_QUOTAS,
  type QuotaLimits,
  type QuotaOverrides,
  utcDay,
} from '../../quotas/domain/quota';

/**
 * One organization in the operator's usage report (ADR 0037, section 5), from what the control
 * plane stored (#621): nothing is measured for the report. A value it has no measure of yet is
 * null.
 */
export interface UsageRow {
  readonly id: string;
  readonly slug: string;
  /** Its suspension's reason, or null. */
  readonly suspension: SuspensionReason | null;
  /** Its servers, removed ones left out. */
  readonly servers: number;
  readonly registryBytes: number | null;
  /** Bytes of logs accepted since midnight UTC. */
  readonly logBytesToday: number | null;
  /** Deployments started in the last 24 hours. */
  readonly deployments24h: number;
  /** Its limits in force, as `name=value` pairs; null when none is set. */
  readonly quotas: string | null;
}

/** What the quotas stored of an organization's usage (`organization_usage`), if anything. */
export interface StoredMeasures {
  readonly registryBytes: number;
  readonly registryMeasuredAt: Date | null;
  /** `YYYY-MM-DD`, the UTC day `logBytes` counts; null before any log. */
  readonly logDay: string | null;
  readonly logBytes: number;
}

/** Its images in the registry, as last measured; null before the first measure. */
export function registryBytesOf(stored: StoredMeasures | undefined): number | null {
  return stored?.registryMeasuredAt ? stored.registryBytes : null;
}

/**
 * Its log bytes of the UTC day of `now`, as last written (up to a minute behind the count): none
 * when the count stored is of another day, or when it never sent a line.
 */
export function logBytesOn(stored: StoredMeasures | undefined, now: Date): number {
  return stored?.logDay === utcDay(now) ? stored.logBytes : 0;
}

/**
 * Its limits in force, `name=value` separated by commas, in the order of the quotas, bytes for the
 * registry and the logs; `*` marks the organization's own, which replaces the installation's.
 * Null when no quota limits it.
 */
export function quotasText(limits: QuotaLimits, overrides: QuotaOverrides): string | null {
  const set = ORGANIZATION_QUOTAS.flatMap((quota) => {
    const limit = limits[quota];
    if (limit === null) return [];
    return [`${quota}=${String(limit)}${overrides[quota] === undefined ? '' : '*'}`];
  });
  return set.length ? set.join(',') : null;
}

/** What weighs most on the shared control plane first: its disk, then its log store, then work. */
export function heaviestFirst(a: UsageRow, b: UsageRow): number {
  return (
    (b.registryBytes ?? 0) - (a.registryBytes ?? 0) ||
    (b.logBytesToday ?? 0) - (a.logBytesToday ?? 0) ||
    b.deployments24h - a.deployments24h ||
    b.servers - a.servers ||
    (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
  );
}

export const USAGE_HEADER = [
  'id',
  'slug',
  'suspended',
  'servers',
  'registry_bytes',
  'log_bytes_today',
  'deployments_24h',
  'quotas',
].join('\t');

/** One tab-separated line; a value never holds a tab or a line end, so the columns hold. */
export function usageLine(row: UsageRow): string {
  return [
    row.id,
    row.slug,
    row.suspension ?? '-',
    String(row.servers),
    row.registryBytes === null ? '-' : String(row.registryBytes),
    row.logBytesToday === null ? '-' : String(row.logBytesToday),
    String(row.deployments24h),
    row.quotas ?? '-',
  ]
    .map((value) => value.replace(/[\t\r\n]/g, ' '))
    .join('\t');
}
