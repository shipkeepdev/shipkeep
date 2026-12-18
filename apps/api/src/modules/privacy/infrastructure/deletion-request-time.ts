import type { Prisma } from '../../../platform/prisma/generated/client';

/**
 * The time of a deletion request, read by the database once this transaction holds, shared, the
 * lock a backup's start takes exclusively (ADR 0037, section 8; 20261219010000_backup_gate_lock).
 * The lock lasts until the transaction ends: a run that starts meanwhile waits for it to commit,
 * and its dump holds the request; a request that waited for a start is dated after it. Rounded up
 * to the millisecond, as the application keeps times.
 */
export async function deletionRequestTime(client: Prisma.TransactionClient): Promise<Date> {
  const rows = await client.$queryRaw<
    { at: Date }[]
  >`SELECT shipkeep_deletion_requested_at() AS at`;
  const at = rows.at(0)?.at;
  if (!at) throw new Error('the deletion request was not dated');
  return at;
}
