/**
 * How full a volume is against its declared size (ADR 0038, section 9): `high` from 80 % of it,
 * `over` past it. Nothing bounds a volume on a server, so `over` happens: it is shown, and nothing
 * is ever stopped for it.
 */
export const USAGE_LEVELS = ['ok', 'high', 'over'] as const;
export type UsageLevel = (typeof USAGE_LEVELS)[number];

/** From this share of a volume's size, or of a server's disk, the interface warns. */
export const HIGH_USAGE = 0.8;

/** The level of `used` bytes in `size`; `ok` before the first measurement. */
export function usageLevel(used: number | null, size: number): UsageLevel {
  if (used === null) return 'ok';
  if (used > size) return 'over';
  return used / size >= HIGH_USAGE ? 'high' : 'ok';
}
