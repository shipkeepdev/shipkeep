import { randomBytes } from 'node:crypto';

/**
 * The `application_name` of every PostgreSQL connection this process opens, Prisma's and the job
 * queue's: one per start, so that `pg_stat_activity` tells this control plane's sessions from
 * those another process left (#626), whatever the clocks do.
 */
export const CONNECTION_NAME = `shipkeep-control-plane-${randomBytes(6).toString('hex')}`;
