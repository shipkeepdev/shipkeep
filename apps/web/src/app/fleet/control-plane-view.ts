import { actionReasonLabel } from '../delivery/agent-action-rows';

import type { ControlPlane, ControlPlaneUpgrade } from './fleet-api';

/** After this long an upgrade is worth a look at the server: the images alone can take minutes. */
export const SLOW_MS = 15 * 60_000;

/** How the last upgrade ended, when there is something to say of it. Texts are English, for `| t`. */
export interface UpgradeEnd {
  readonly version: string;
  /** What happened, with `{version}` asked for and `{running}`. */
  readonly title: string;
  /** Why, with the same placeholders; null when nobody knows. */
  readonly why: string | null;
  /** A few words from the agent, when there is no sentence for its reason. */
  readonly detail: string | null;
  /** What to run on the server; `byHand` upgrades it there, `journal` says what happened. */
  readonly run: 'byHand' | 'journal' | null;
}

/** What the page of the control plane's server says of its version. */
export type ControlPlaneView =
  /** Nothing read yet, or the control plane runs elsewhere: the page says nothing. */
  | { readonly kind: 'hidden' }
  | {
      readonly kind: 'upgrading';
      readonly version: string;
      /** The interface does not answer: the page is all there is until it does. */
      readonly closed: boolean;
      readonly slow: boolean;
    }
  | {
      readonly kind: 'idle';
      readonly running: string;
      readonly development: boolean;
      readonly release: { readonly version: string; readonly notesUrl: string } | null;
      readonly releasesRead: boolean;
      /** Why it cannot be upgraded now. */
      readonly obstacle: string | null;
      /** When it went to the version it runs from here, and what went wrong otherwise. */
      readonly upgradedAt: string | null;
      readonly end: UpgradeEnd | null;
    };

const OBSTACLES: Readonly<
  Record<NonNullable<NonNullable<ControlPlane['machine']>['obstacle']>, string>
> = {
  agent_outdated:
    'The agent of this server is too old to upgrade the control plane. Upgrade the agents first, on the Servers page.',
  not_connected:
    'The agent of this server is not connected, and the upgrade goes through it. Check shipkeep-agent on the server.',
};

const TITLES: Readonly<Partial<Record<ControlPlaneUpgrade['state'], string>>> = {
  refused: 'The upgrade to {version} did not start. Nothing was changed.',
  rolled_back:
    'The upgrade to {version} did not work. Shipkeep went back to {running}, with everything it had.',
  failed: 'The upgrade to {version} failed, and going back to {running} did not finish.',
  unanswered: 'The server did not say how the upgrade to {version} ended. Shipkeep runs {running}.',
};

type Reason = NonNullable<ControlPlaneUpgrade['reason']>;
/** Why, in a sentence that says what to do when there is something to do. */
const WHY: Readonly<Partial<Record<Reason, string>>> = {
  unsupported_action: 'The agent of this server does not know how to do it. Upgrade it first.',
  deadline_exceeded: 'The server was too busy to take it in time. Try again.',
  disk_full: 'The disk of the server is full. Free some space, then try again.',
  upgrade_unverified:
    'The signature of {version} did not verify, so the server did not use it. Do not install this release by hand either.',
  upgrade_unavailable:
    'The server could not download {version} from GitHub. Check that it reaches github.com, then try again.',
  control_plane_elsewhere: 'Its agent is not set up as the one of the control plane.',
  control_plane_by_hand:
    'This installation is older than upgrades from the interface. Upgrade it on the server this once; the next upgrades can start from here.',
  control_plane_invalid_bundle: 'The release is not complete. Wait for the next one.',
  control_plane_not_running:
    'The control plane or its database was not running normally. Check its containers on the server, then try again.',
  control_plane_same_release: 'The server runs this version already.',
  control_plane_files_changed:
    'Files of the installation were changed by hand, and the upgrade would replace them. Upgrade it on the server: the script names them and keeps a copy.',
  control_plane_pull_failed:
    'The server could not download the images of {version}. Check that it reaches ghcr.io and docker.io, then try again.',
  control_plane_older_release: '{version} is older than the version that runs.',
  control_plane_no_room:
    'The disk of the server has no room for a copy of the database, which the upgrade keeps to go back to. Free some space, then try again.',
  control_plane_postgres_major:
    '{version} runs another major version of PostgreSQL, which has its own procedure. Its release notes say how.',
  control_plane_other_files:
    'This installation was started with Compose files of its own, which an upgrade does not know.',
  control_plane_copy_failed: 'The database could not be copied.',
  control_plane_migration_failed:
    'The new version did not start, or could not change the database.',
  control_plane_check_failed: 'The new version started, and did not answer.',
  control_plane_start_failed: 'The new version worked when it was checked, then did not start.',
  control_plane_interrupted: 'The server stopped during the upgrade.',
  control_plane_failed:
    'Somebody has to finish it on the server. Your data is there, in the database or in its copy.',
};
const BY_HAND: ReadonlySet<Reason> = new Set<Reason>([
  'control_plane_by_hand',
  'control_plane_files_changed',
]);

/** `closed`: the interface stopped answering while the upgrade `overview` names was under way. */
export function controlPlaneView(
  overview: ControlPlane | null,
  nodeId: string,
  closed: boolean,
  now: number,
): ControlPlaneView {
  const machine = overview?.machine;
  if (!machine || machine.nodeId !== nodeId) return { kind: 'hidden' };
  const { upgrade } = machine;
  if (upgrade && (closed || upgrade.state === 'running'))
    return {
      kind: 'upgrading',
      version: upgrade.version,
      closed,
      slow: now - Date.parse(upgrade.requestedAt) >= SLOW_MS,
    };
  const { version: running } = overview;
  return {
    kind: 'idle',
    running,
    development: running === 'dev',
    release: machine.release,
    releasesRead: machine.releasesRead,
    obstacle: machine.obstacle ? OBSTACLES[machine.obstacle] : null,
    upgradedAt:
      upgrade?.state === 'succeeded' && upgrade.version === running
        ? (upgrade.endedAt ?? upgrade.requestedAt)
        : null,
    // Once another release is offered, what became of this one is history.
    end:
      upgrade && (!machine.release || machine.release.version === upgrade.version)
        ? upgradeEnd(upgrade)
        : null,
  };
}

function upgradeEnd({ version, state, reason }: ControlPlaneUpgrade): UpgradeEnd | null {
  const title = TITLES[state];
  if (!title) return null;
  const why = reason ? (WHY[reason] ?? null) : null;
  return {
    version,
    title,
    why,
    detail: reason && !why ? actionReasonLabel(reason) : null,
    run:
      reason && BY_HAND.has(reason)
        ? 'byHand'
        : state === 'refused' || reason === 'control_plane_interrupted'
          ? null
          : 'journal',
  };
}

/** What a refused request says, by the API's problem code; null for the page's generic text. */
export function upgradeRefusal(code: string | undefined): string | null {
  switch (code) {
    case 'control_plane_upgrade_running':
      return 'An upgrade is already under way.';
    case 'control_plane_upgrade_version_changed':
      return 'Another release is offered now. Read what it changes, then ask again.';
    case 'control_plane_upgrade_not_needed':
      return 'No newer release is offered any more.';
    case 'control_plane_release_unavailable':
      return 'The release could not be read from GitHub. Check that the control plane reaches github.com and api.github.com.';
    case 'control_plane_not_connected':
      return OBSTACLES.not_connected;
    case 'control_plane_agent_outdated':
      return OBSTACLES.agent_outdated;
    default:
      return null;
  }
}
