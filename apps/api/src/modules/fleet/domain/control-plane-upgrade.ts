import { type ActionReason, actionReason, type AgentActionRecord } from './agent-action';
import { compareVersions, parseReleaseVersion, type ReleaseVersion } from './agent-upgrade';
import type { NodeFacts } from './node';

/**
 * The control plane's own upgrade, asked by an owner (ADR 0028, section 3). Its state is the newest
 * `UpgradeControlPlane` of the machine it runs on: there is no other record of it, since the one an
 * upgrade would write goes back with the database when the upgrade does.
 */

/** The roles an agent reports on the control plane's machine: with applications beside it, or alone. */
export const CONTROL_PLANE_ROLES = ['control-plane', 'control-plane-only'] as const;

export function runsControlPlane(facts: NodeFacts): boolean {
  return CONTROL_PLANE_ROLES.some((role) => role === facts['role']);
}

/** The last release whose agent does not know `UpgradeControlPlane`. */
const LAST_AGENT_WITHOUT_CONTROL_PLANE_UPGRADES = parseReleaseVersion('0.1.0-beta.3');

/**
 * Whether an agent of this version can hand a release to the control plane's machine. `dev` is one
 * built from source, as development and the tests run it.
 */
export function upgradesControlPlane(agentVersion: unknown): boolean {
  const version = parseReleaseVersion(agentVersion);
  return (
    agentVersion === 'dev' ||
    (version !== null &&
      LAST_AGENT_WITHOUT_CONTROL_PLANE_UPGRADES !== null &&
      compareVersions(version, LAST_AGENT_WITHOUT_CONTROL_PLANE_UPGRADES) > 0)
  );
}

// ---------------------------------------------------------------------------------------------
// Releases
// ---------------------------------------------------------------------------------------------

/** A published release that holds the control plane's bundle and its signature. */
export interface ControlPlaneRelease {
  readonly version: ReleaseVersion;
  /** By its version, or because GitHub marks it so: one held back from stable installations. */
  readonly prerelease: boolean;
}

/** The bundle of a release, named as `release.yml` publishes it. */
export function controlPlaneBundle(version: ReleaseVersion): string {
  return `shipkeep-control-plane_${version.text}.tar.gz`;
}

/** Where a release says what it changes. Built from the version, never taken from GitHub's answer. */
export function releaseNotes(version: ReleaseVersion): string {
  return `https://github.com/shipkeepdev/shipkeep/releases/tag/v${version.text}`;
}

/** The newest release after the one that runs; a prerelease only for who runs one already. */
export function offeredRelease(
  running: ReleaseVersion,
  releases: readonly ControlPlaneRelease[],
): ReleaseVersion | null {
  let newest: ReleaseVersion | null = null;
  for (const { version, prerelease } of releases) {
    if (prerelease && running.prerelease.length === 0) continue;
    if (compareVersions(version, newest ?? running) > 0) newest = version;
  }
  return newest;
}

// ---------------------------------------------------------------------------------------------
// The upgrade asked last
// ---------------------------------------------------------------------------------------------

/**
 * How long the machine has to answer. Its service is stopped after 4 hours (`TimeoutStartSec` of
 * shipkeep-upgrade.service), which holds a backup it waits for, the download of the images, the copy
 * of the database, 30 minutes of migrations and 10 to answer, or the way back. The agent takes up to
 * 10 minutes before it, to download the bundle. A shorter deadline would end the action while the
 * service still works, and lose why it went back; the 20 minutes left are for an agent that restarts
 * meanwhile. Nothing else of the server waits for it (ADR 0028, section 3).
 */
export const CONTROL_PLANE_UPGRADE_MS = 270 * 60_000;

/** The idempotency key of an upgrade, which says which version was asked for. */
export function controlPlaneUpgradeKey(version: ReleaseVersion, id: string): string {
  return `cp:${version.text}:${id}`;
}
const UPGRADE_KEY = /^cp:([0-9A-Za-z.-]{1,64}):[0-9a-f-]{36}$/;

export const CONTROL_PLANE_UPGRADE_STATES = [
  // Asked, and the machine has not said how it ended.
  'running',
  // The control plane runs the version asked for.
  'succeeded',
  // Nothing was changed: the reason says why.
  'refused',
  // It was tried, and the previous version runs again, with everything it had.
  'rolled_back',
  // It was tried, and going back did not finish: somebody has to look at the machine.
  'failed',
  // The machine never said how it ended, or said something the control plane does not know.
  'unanswered',
] as const;
export type ControlPlaneUpgradeState = (typeof CONTROL_PLANE_UPGRADE_STATES)[number];

export interface ControlPlaneUpgrade {
  /** The action's id. */
  readonly id: string;
  readonly version: string;
  readonly state: ControlPlaneUpgradeState;
  readonly reason: ActionReason | null;
  readonly requestedAt: Date;
  /** When its machine said how it ended, or ran out of time; null before that. */
  readonly endedAt: Date | null;
}

/** An `UpgradeControlPlane` as the queue holds it, without its payload. */
export type ControlPlaneUpgradeAction = Pick<
  AgentActionRecord,
  'id' | 'idempotencyKey' | 'state' | 'error' | 'deadline' | 'createdAt' | 'completedAt'
>;

/** How an upgrade ended, by what its agent said. Any other reason says nothing of the machine. */
const ENDS: Readonly<Partial<Record<ActionReason, ControlPlaneUpgradeState>>> = {
  // Before the request reached the machine's service.
  malformed_request: 'refused',
  unsupported_action: 'refused',
  stale_lease_epoch: 'refused',
  invalid_input: 'refused',
  idempotency_conflict: 'refused',
  disk_full: 'refused',
  upgrade_unverified: 'refused',
  upgrade_unavailable: 'refused',
  control_plane_elsewhere: 'refused',
  control_plane_by_hand: 'refused',
  // The service's own refusals, before it changed anything (upgrade.sh, `refuse`).
  control_plane_invalid_bundle: 'refused',
  control_plane_not_running: 'refused',
  control_plane_same_release: 'refused',
  control_plane_files_changed: 'refused',
  control_plane_pull_failed: 'refused',
  control_plane_older_release: 'refused',
  control_plane_no_room: 'refused',
  control_plane_postgres_major: 'refused',
  control_plane_other_files: 'refused',
  // What it put back (`give_up`).
  control_plane_copy_failed: 'rolled_back',
  control_plane_migration_failed: 'rolled_back',
  control_plane_check_failed: 'rolled_back',
  // It did not open once checked, and nothing goes back by itself then: the version of before that
  // runs, for this to be read, is one somebody put back on the machine (`--go-back`).
  control_plane_start_failed: 'rolled_back',
  control_plane_interrupted: 'rolled_back',
  control_plane_failed: 'failed',
};

/**
 * The upgrade asked last, from its action and the version that runs. Null when the key is not an
 * upgrade's, or when the control plane has gone past that version since: it says nothing any more.
 *
 * The version that runs wins over the action. An upgrade that worked while the agent was away can end
 * as expired or undone. One that went back leaves the action unfinished, since the database is the
 * copy taken when the control plane had stopped: it ends when the agent says it again.
 */
export function controlPlaneUpgrade(
  running: ReleaseVersion | null,
  action: ControlPlaneUpgradeAction,
  now: Date,
): ControlPlaneUpgrade | null {
  const asked = parseReleaseVersion(UPGRADE_KEY.exec(action.idempotencyKey)?.[1]);
  if (!asked) return null;
  const since = running ? compareVersions(running, asked) : -1;
  if (since > 0) return null;
  const { state, reason } = since === 0 ? SUCCEEDED : outcome(action, now);
  const overdue = state === 'unanswered' && action.completedAt === null;
  return {
    id: action.id,
    version: asked.text,
    state,
    reason,
    requestedAt: action.createdAt,
    endedAt: overdue ? action.deadline : action.completedAt,
  };
}

type Outcome = Pick<ControlPlaneUpgrade, 'state' | 'reason'>;
const SUCCEEDED: Outcome = { state: 'succeeded', reason: null };

function outcome(action: ControlPlaneUpgradeAction, now: Date): Outcome {
  switch (action.state) {
    case 'succeeded':
      return SUCCEEDED;
    case 'cancelled':
      // Undone before its first step.
      return { state: 'refused', reason: null };
    case 'failed':
    case 'compensated': {
      const reason = actionReason(action.error);
      // Out of time before it began; one that had begun may have left the service at work.
      if (reason === 'deadline_exceeded' && action.state === 'failed')
        return { state: 'refused', reason };
      return { state: ENDS[reason] ?? 'unanswered', reason };
    }
    case 'expired': {
      // Its agent may have said since that it never ran.
      const reason = action.error === null ? null : actionReason(action.error);
      return { state: reason === 'deadline_exceeded' ? 'refused' : 'unanswered', reason };
    }
    default:
      return action.deadline > now
        ? { state: 'running', reason: null }
        : { state: 'unanswered', reason: null };
  }
}
