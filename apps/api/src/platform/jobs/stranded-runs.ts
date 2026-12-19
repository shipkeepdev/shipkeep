import type { JobQueue } from './job-queue';

/** A run that failed is tried again after this long, doubling up to `RETRY_MAX_SECONDS`. */
const RETRY_FIRST_SECONDS = 15;
const RETRY_MAX_SECONDS = 300;

/** How long the next run waits after this many failed in a row (issue #486). */
export function retryDelay(failures: number): number {
  return Math.min(RETRY_FIRST_SECONDS * 2 ** Math.min(failures - 1, 10), RETRY_MAX_SECONDS);
}

/**
 * The latest job of each key that failed for good: pg-boss gave up on it, and nothing else would
 * run it again. The jobs schema holds no tenant data beyond these identifiers, and each run reads
 * its subject in its own organization's transaction.
 */
const STRANDED = `
  SELECT DISTINCT ON (j.singleton_key) j.data
  FROM shipkeep_jobs.job j
  WHERE j.name = $1 AND j.state = 'failed'
    AND NOT EXISTS (
      SELECT 1 FROM shipkeep_jobs.job later
      WHERE later.name = j.name AND later.singleton_key = j.singleton_key
        AND later.created_on > j.created_on)
  ORDER BY j.singleton_key, j.created_on DESC
  LIMIT $2`;

/** The data of the jobs of a queue that were given up, at most `limit`. */
export async function strandedRuns(
  jobs: JobQueue,
  queue: string,
  limit: number,
): Promise<Record<string, unknown>[]> {
  const { rows } = await jobs.getDb().executeSql(STRANDED, [queue, limit]);
  return (rows as { data?: unknown }[]).map(({ data }) =>
    typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {},
  );
}
