import { SESSION_IDLE_MS } from './identity-policy';

// How long the records of an account's sessions, links and unfinished sign-up are kept once they
// serve nothing any more (ADR 0037, section 3). They hold addresses: none stays for ever.

const DAY_MS = 24 * 60 * 60 * 1000;

/** A session that ended keeps its address and its browser for 90 days: enough to look into misuse. */
export const ENDED_SESSION_RETENTION_MS = 90 * DAY_MS;
/** A verification or reset link that expired: only a hash and its times, for 30 days. */
export const EXPIRED_LINK_RETENTION_MS = 30 * DAY_MS;
/** A sign-up whose address nobody confirmed gives the address back after 30 days. */
export const UNCONFIRMED_ACCOUNT_RETENTION_MS = 30 * DAY_MS;

/** What is old enough at `now` to be deleted: whatever ended, expired or began before these. */
export interface RetentionLimits {
  /** Sessions revoked or expired before this... */
  readonly sessionsEndedBefore: Date;
  /** ...or whose last activity was before this: idle, they had ended by then. */
  readonly sessionsLastSeenBefore: Date;
  readonly linksExpiredBefore: Date;
  readonly accountsCreatedBefore: Date;
}

export function retentionLimits(now: Date): RetentionLimits {
  const before = (ms: number) => new Date(now.getTime() - ms);
  return {
    sessionsEndedBefore: before(ENDED_SESSION_RETENTION_MS),
    sessionsLastSeenBefore: before(ENDED_SESSION_RETENTION_MS + SESSION_IDLE_MS),
    linksExpiredBefore: before(EXPIRED_LINK_RETENTION_MS),
    accountsCreatedBefore: before(UNCONFIRMED_ACCOUNT_RETENTION_MS),
  };
}
