import { compareVersions, parseReleaseVersion } from '../../fleet/domain/agent-upgrade';

import type { HealthPlan } from './container-plan';

/** The last release whose agent gives up on a port after three refusals, starting application or not. */
const LAST_IMPATIENT_AGENT = parseReleaseVersion('0.1.0-beta.7');

/**
 * Whether an agent of this version waits for a port until its check's deadline (ADR 0039, section
 * 4). A development build does: it is newer than any release that does not.
 */
export function waitsForPort(agentVersion: unknown): boolean {
  const version = parseReleaseVersion(agentVersion);
  return (
    version === null ||
    LAST_IMPATIENT_AGENT === null ||
    compareVersions(version, LAST_IMPATIENT_AGENT) > 0
  );
}

/** The most failures in a row an agent may be asked to accept, and how far apart they last 2 minutes. */
const MOST_FAILURES = 10;
const SPREAD_INTERVAL_MS = 12_000;

/**
 * The check of a port as an agent that does not wait takes it: as many failures as it accepts, far
 * enough apart to leave the application its two minutes. It sees the port open up to 12 seconds
 * later. A check of a path, or one that says how many failures are too many, is the same for every
 * agent.
 */
export function spreadOut(health: HealthPlan): HealthPlan {
  if (health.path !== null || health.unhealthyThreshold !== undefined) return health;
  return {
    ...health,
    intervalMs: Math.max(health.intervalMs, SPREAD_INTERVAL_MS),
    unhealthyThreshold: MOST_FAILURES,
  };
}
