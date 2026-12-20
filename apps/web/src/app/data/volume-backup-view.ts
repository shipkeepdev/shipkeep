import { type EnvironmentVolume } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';

import { lastBackup, LEVELS, planText } from './backup-view';
import { type VolumeRestore } from './volume-api';

/** A volume as `volumes:` declares it. */
export interface DeclaredVolume {
  readonly name: string;
  readonly path: string;
  readonly size?: string;
  readonly backup?: {
    readonly schedule: string;
    readonly keep?: number;
    readonly pause?: boolean;
  };
}

type Shown = Text & { readonly color?: string; readonly dim?: boolean };

/** When a volume is backed up and how old its last good backup is. Its schedule is in the file. */
export function backupCell(
  declared: DeclaredVolume,
  volume: EnvironmentVolume | undefined,
  now = Date.now(),
): { readonly plan: Shown; readonly last: Shown | null } {
  const backup = volume?.backup;
  const last = backup?.lastSucceededAt ? lastBackup(backup, now) : null;
  if (backup?.schedule) {
    const color = LEVELS.get(backup.level);
    return { plan: { ...planText(backup.schedule.cron), ...(color ? { color } : {}) }, last };
  }
  // A deployment is what makes a schedule of the file run.
  const t = declared.backup ? 'from the next deployment on' : last ? 'no schedule' : 'no backup';
  return { plan: { t, dim: true }, last };
}

/** What a person asks, from the backup chosen for each volume; '' leaves one as it is. */
export function restoreRequest(
  chosen: ReadonlyMap<string, string>,
  serverId: string,
): {
  readonly request: {
    volumes: { name: string; backupId: string }[];
    serverId?: string;
  } | null;
  /** On another server, an application would start without these. */
  readonly missing: readonly string[];
} {
  const volumes = [...chosen].flatMap(([name, backupId]) => (backupId ? [{ name, backupId }] : []));
  const missing = serverId ? [...chosen].flatMap(([name, id]) => (id ? [] : [name])) : [];
  return {
    request:
      volumes.length && !missing.length ? { volumes, ...(serverId ? { serverId } : {}) } : null,
    missing,
  };
}

export interface LastRestore {
  readonly at: string;
  readonly volumes: readonly string[];
  /** The deployment that does it: cancelling that one gives it up. */
  readonly deploymentId: string | null;
  readonly stage: VolumeRestore['state'];
  readonly failure: string | null;
  readonly endedAt: string | null;
}
/** The last restore into an application: one deployment brings several volumes back. */
export function lastRestore(restores: readonly VolumeRestore[]): LastRestore | null {
  const latest = restores.at(0);
  if (!latest) return null;
  const together = restores.filter(
    ({ id, deploymentId }) =>
      id === latest.id || (deploymentId !== null && deploymentId === latest.deploymentId),
  );
  return {
    at: latest.createdAt,
    volumes: together.map(({ volumeName }) => volumeName),
    deploymentId: latest.deploymentId,
    stage: latest.state,
    failure: latest.failure,
    endedAt: latest.endedAt,
  };
}

/** How long a page says that a restore changed nothing: the list of deployments keeps it. */
const FAILURE_SHOWN_MS = 7 * 24 * 3_600_000;
/** Whether the last restore is worth saying: it goes on, or changed nothing lately. */
export const isNews = ({ stage, endedAt }: LastRestore, now = Date.now()): boolean =>
  stage !== 'succeeded' && (endedAt === null || now - Date.parse(endedAt) < FAILURE_SHOWN_MS);

const CANCELLED =
  'The deployment that brought the data back was cancelled. The app runs on the data it had.';
/** Why a restore changed nothing: the deployment that did it says the rest. */
export const failureOfRestore = (failure: string): string =>
  failure.startsWith('The deployment that brought the data back was cancelled.')
    ? CANCELLED
    : 'The deployment that brought the data back failed, and says why. The app runs on the data it had.';

/** Why a backup or a restore of a volume was refused, in words, by problem code (SPEC 10). */
const REFUSED: ReadonlyMap<string, string> = new Map([
  [
    'application_deploying',
    'A deployment of this app is under way, and this backup would pause it. Try again once it has ended, or without the pause.',
  ],
  ['deployment_in_progress', 'A deployment of this app is under way. Try again once it has ended.'],
  ['application_in_maintenance', 'This app is in maintenance. End it, then restore.'],
  [
    'application_never_deployed',
    'This app was never deployed: deploy it once, then restore its data.',
  ],
  ['backup_running', 'A backup of this volume is already under way.'],
  ['backup_ended', 'This backup has already ended.'],
  ['backup_completing', 'This backup is almost done: it ends in a moment.'],
  [
    'backup_not_succeeded',
    'This backup holds nothing to restore: only one that succeeded can be restored.',
  ],
  [
    'backup_target_missing',
    'This organization has no backup storage yet. An administrator connects one on the Integrations page.',
  ],
  [
    'backup_target_removed',
    'The storage of this backup was removed from Shipkeep, and the key that opens its archive with it. If the archive is still in its bucket, only the recovery key opens it, by hand.',
  ],
  [
    'backup_target_unreadable',
    'What Shipkeep keeps of this storage could not be read. An administrator gives its credentials again on the Integrations page.',
  ],
  [
    'restore_needs_deploy',
    'Restoring deploys this app again, and you may not deploy it. Ask an administrator of this environment.',
  ],
  ['restore_needs_server', 'The server of its data was removed: choose the one to restore on.'],
  ['server_unreachable', 'That server does not answer. Try again once it is connected.'],
  [
    'volume_not_in_release',
    'The release that serves has no volume of that name: deploy the configuration that names it first.',
  ],
  [
    'volume_not_ready',
    'This volume is not on its server yet, or is being deleted: there is nothing to back up.',
  ],
  ['volume_server_removed', 'The server that holds this volume was removed from Shipkeep.'],
  [
    'volumes_left_behind',
    'On another server, this app would start without some of its volumes: give a backup of each.',
  ],
  [
    'agent_upgrade_required',
    'The agent of that server is too old for this. Upgrade it on the Servers page, then try again.',
  ],
]);
export const volumeRefusalOf = (code: string | null): string | null =>
  REFUSED.get(code ?? '') ?? null;
