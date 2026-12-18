import type { SuspensionReason } from '@shipkeep/domain';

/**
 * One organization in the operator's usage report (ADR 0037, section 5). A measure that this
 * installation does not take yet is null: registry bytes, the day's log bytes and the quotas come
 * with the quotas (#621).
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
  /** Its quotas, as `name=value` pairs. */
  readonly quotas: string | null;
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
