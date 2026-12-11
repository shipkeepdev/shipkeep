import { randomBytes } from 'node:crypto';

/**
 * The `application_name` of every PostgreSQL connection this process opens, Prisma's and the job
 * queue's: one per start, so that `pg_stat_activity` tells this control plane's sessions from
 * those another process left (#626), whatever the clocks do.
 */
export const CONNECTION_NAME = `shipkeep-control-plane-${randomBytes(6).toString('hex')}`;

/**
 * `connectionString` with CONNECTION_NAME as its `application_name`: pg lets the string's
 * parameters override its options, so one already in DATABASE_URL would otherwise win. A string
 * that is not a URL is returned as it is, and the pool's option names its sessions.
 */
export function withConnectionName(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return connectionString;
  }
  url.searchParams.set('application_name', CONNECTION_NAME);
  return url.toString();
}
