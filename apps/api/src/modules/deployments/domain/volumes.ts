import { type ShipkeepConfig, volumePath } from '@shipkeep/config-schema';
import { ConflictError, type PlacementRejection, usageLevel } from '@shipkeep/domain';

import { backupLevel } from '../../backups/domain/backup-schedule';
import type { BackupStanding } from '../../backups/domain/backups-row';

import { sizeBytes } from './container-plan';
import { type RemovalAsked, volumeRemoval } from './volume-removal';

/** What `volumes[].size` is when it is left out (ADR 0038, section 9). */
export const DEFAULT_VOLUME_SIZE = '5Gi';

/** A volume of an application as stored, attached or not. */
export interface StoredVolume {
  readonly id: string;
  /** `volumes[].name`: a release finds its volumes again by it. */
  readonly name: string;
  readonly dockerName: string;
  /** Its declared size, which its server keeps room for. */
  readonly sizeBytes: number;
  /** What it held at `measuredAt`; both null before its server measured it. */
  readonly usedBytes: number | null;
  readonly measuredAt: Date | null;
  /** The server that holds its data; it never changes. */
  readonly nodeId: string;
  readonly serverName: string;
  readonly serverRemoved: boolean;
  /** Since when no release of the application mounts it. */
  readonly detachedAt: Date | null;
  /** The removal of its data that was last asked, once its deletion was confirmed. */
  readonly removal: RemovalAsked | null;
  /** Since when its server is known to have it; null until that server said so. */
  readonly madeAt: Date | null;
}

interface Named {
  readonly id: string;
  readonly name: string;
}
/**
 * What a restore has to do with a volume that nothing serves from: it `fills` it now, it `failed`
 * and left it, or it `replaced` it with the restored data (ADR 0038, section 7).
 */
export const VOLUME_RESTORES = ['fills', 'failed', 'replaced'] as const;
export interface VolumeRestore {
  readonly what: (typeof VOLUME_RESTORES)[number];
  readonly backupId: string;
  /** When it ended, or was asked while it runs. */
  readonly at: Date;
}

/** A volume with whose it is, as its server's page and the Overview show it. */
export interface OwnedVolume extends StoredVolume {
  /** Both null once the one it belonged to is deleted: it is then detached. */
  readonly application: Named | null;
  readonly database: Named | null;
  readonly project: Named;
  readonly environment: Named;
  /** Its backups; null for a database's, whose backups are its own. */
  readonly backup: BackupStanding | null;
  /** Why it is there, when a restore left it detached; null for any other. */
  readonly restore: VolumeRestore | null;
}

/** A volume that a deployment fills from a backup, to take the place of the one of that name. */
export interface RestoredVolume {
  readonly restoreId: string;
  /** `volumes[].name`, of the one it replaces once the deployment serves. */
  readonly name: string;
  readonly volumeId: string;
  /** Its server has the data. */
  readonly restored: boolean;
}

/**
 * The application's volumes as the deployment that restores some sees them: each has the name of the
 * one it replaces, which keeps it for everyone else until that deployment serves.
 */
export function withRestored(
  stored: readonly StoredVolume[],
  restoring: readonly RestoredVolume[],
): StoredVolume[] {
  const names = new Map(restoring.map(({ volumeId, name }) => [volumeId, name]));
  const replaced = new Set(names.values());
  return stored.flatMap((volume) => {
    const name = names.get(volume.id);
    if (name !== undefined) return [{ ...volume, name }];
    return replaced.has(volume.name) ? [] : [volume];
  });
}

/** One of a release's `volumes`, as its containers mount it. */
export interface ReleaseVolume {
  readonly name: string;
  readonly path: string;
  /** Its name in Docker, on the release's server; null until the application holds it there. */
  readonly dockerName: string | null;
  /** Its server made it before: when it is gone there, its data is too, and nothing starts. */
  readonly made: boolean;
  /** The restore that fills it, until its server has the data. */
  readonly restoreId?: string;
}

/**
 * A volume's name in Docker. It follows from the application and the entry alone, so that a
 * control plane restored from a backup older than the volume finds the data again instead of
 * starting the application on an empty volume. It does not know that the volume must exist, so
 * the agent may create it: what it finds is what it keeps.
 */
export function dockerVolumeName(applicationId: string, name: string): string {
  return `sk-vol-${applicationId.slice(-12)}-${name}`;
}

/** The release's volumes, each with its name in Docker once attached on `nodeId`. */
export function releaseVolumes(
  config: ShipkeepConfig,
  stored: readonly StoredVolume[],
  nodeId: string | undefined,
  restoring: readonly RestoredVolume[] = [],
): ReleaseVolume[] {
  return (config.volumes ?? []).map(({ name, path }) => {
    const found = stored.find((volume) => volume.name === name);
    const ready = found && found.nodeId === nodeId && found.detachedAt === null;
    const restore = restoring.find(({ volumeId, restored }) => volumeId === found?.id && !restored);
    return {
      name,
      path: volumePath(path),
      dockerName: ready ? found.dockerName : null,
      made: found !== undefined && found.madeAt !== null,
      ...(restore ? { restoreId: restore.restoreId } : {}),
    };
  });
}

/** Those of the application's volumes the configuration names: they decide where it runs. */
export function namedVolumes(
  config: ShipkeepConfig,
  stored: readonly StoredVolume[],
): StoredVolume[] {
  const names = new Set(config.volumes?.map((volume) => volume.name));
  return stored.filter((volume) => names.has(volume.name));
}

/** The size a release declares each of its volumes with, by name. */
export function declaredSizes(config: ShipkeepConfig): Map<string, number> {
  return new Map(
    (config.volumes ?? []).map(({ name, size }) => [
      name,
      sizeBytes(size ?? DEFAULT_VOLUME_SIZE, 'volume size'),
    ]),
  );
}

/** What a volume has not used yet of `size`: all of it before it was measured. */
export function unusedBytes(volume: Pick<StoredVolume, 'usedBytes'>, size: number): number {
  return Math.max(0, size - (volume.usedBytes ?? 0));
}

/**
 * The volumes in the order people look for them: the fullest first, those never measured last.
 * `high` keeps those to warn about: from 80 % of their size, and mounted, since a detached one
 * does not grow.
 */
export function fullest<
  T extends Pick<StoredVolume, 'id' | 'name' | 'sizeBytes' | 'usedBytes' | 'detachedAt'>,
>(volumes: readonly T[], usage?: 'high'): T[] {
  const share = ({ usedBytes, sizeBytes }: T) => (usedBytes === null ? -1 : usedBytes / sizeBytes);
  return volumes
    .filter(
      (volume) =>
        !usage ||
        (volume.detachedAt === null && usageLevel(volume.usedBytes, volume.sizeBytes) !== 'ok'),
    )
    .sort(
      (a, b) => share(b) - share(a) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
    );
}

/**
 * The volumes by what their backups ask of a person: the late ones first, whatever the number, then
 * the one whose last good backup is the oldest.
 */
export function lateFirst<
  T extends { readonly id: string; readonly name: string; readonly backup: BackupStanding },
>(volumes: readonly T[], now: Date): T[] {
  return volumes
    .map((volume) => {
      const { lastSucceededAt, schedule } = volume.backup;
      return {
        volume,
        late: backupLevel(lastSucceededAt, schedule, now) === 'late',
        at: lastSucceededAt?.getTime() ?? 0,
      };
    })
    .sort(
      (a, b) =>
        Number(b.late) - Number(a.late) ||
        a.at - b.at ||
        a.volume.name.localeCompare(b.volume.name) ||
        a.volume.id.localeCompare(b.volume.id),
    )
    .map(({ volume }) => volume);
}

/**
 * The room a release's volumes take that nothing promises yet: the whole size of those it
 * creates, and what it adds to what the others have not used.
 */
export function addedVolumeBytes(config: ShipkeepConfig, stored: readonly StoredVolume[]): number {
  let added = 0;
  for (const [name, size] of declaredSizes(config)) {
    const volume = stored.find((candidate) => candidate.name === name);
    added += volume
      ? Math.max(0, unusedBytes(volume, size) - unusedBytes(volume, volume.sizeBytes))
      : size;
  }
  return added;
}

/**
 * What the application needs before its release mounts its volumes on `nodeId`: the entries seen
 * for the first time are created there, the detached ones attached again. Refuses a volume whose
 * data is on another server, where placement should have put the release, and one whose data is
 * being deleted: its server may remove it at any moment.
 */
export function claimVolumes(
  config: ShipkeepConfig,
  stored: readonly StoredVolume[],
  nodeId: string,
  now: Date,
): { readonly create: readonly string[]; readonly attach: readonly StoredVolume[] } {
  const named = namedVolumes(config, stored);
  if (named.some((volume) => volume.nodeId !== nodeId)) throw volumesNotThere();
  if (named.some((volume) => volumeRemoval(volume.removal, now)?.state === 'requested'))
    throw new ConflictError(
      'volume_being_removed',
      'A volume of this application is being deleted, as it was asked. Nothing was started. Deploy again once it is gone, to start with a new one.',
    );
  const known = new Set(named.map((volume) => volume.name));
  return {
    create: (config.volumes ?? []).map(({ name }) => name).filter((name) => !known.has(name)),
    attach: named.filter((volume) => volume.detachedAt !== null),
  };
}

export function volumesNotThere(): ConflictError {
  return new ConflictError(
    'volumes_not_there',
    'A volume of this application is not on the server it was placed on. It was not started, since it would start without its data.',
  );
}

/** What the one server an application can run on lacks, in words; others keep their own. */
export const LACKS: Partial<Record<PlacementRejection, string>> = {
  volume: 'the volumes of the application are on another one',
  not_ready: 'it is not ready',
  cpu: 'not enough free CPU',
  memory: 'not enough free memory',
  disk: 'not enough free disk space',
  not_allowed: 'scale.placement.nodes does not name it',
};

/**
 * Why an application with volumes was placed nowhere, when its volumes are the reason: they decide
 * its server, so only that one matters. Undefined when they are not (none exists yet).
 */
export function volumesRefusal(
  named: readonly StoredVolume[],
  rejections: Readonly<Record<string, PlacementRejection>>,
  explain: (why: PlacementRejection) => string,
): string | undefined {
  if (!named.length) return undefined;
  if (named.some((volume) => volume.serverRemoved)) return VOLUMES_ON_REMOVED_SERVER;
  if (new Set(named.map((volume) => volume.nodeId)).size > 1) return VOLUMES_SPLIT;
  const server = named[0]?.serverName ?? '';
  const why = rejections[server] as PlacementRejection | undefined;
  return `The volumes of this application are on ${server}, so it runs only there, and that server cannot take it now: ${why ? (LACKS[why] ?? explain(why)) : 'it runs no application'}.`;
}

const VOLUMES_ON_REMOVED_SERVER =
  'The data of this application is on a server that was removed. It was not started on another one, where it would start without that data. To start it empty, give its volumes other names in the configuration.';

const VOLUMES_SPLIT =
  'The volumes of this application are on different servers, so no server can run it with all its data. Remove one of them from the configuration, or give it another name to start with it empty.';

/** What tells the volumes that a restore replaced from those of another: its day and its release. */
export function restoredSet(now: Date, release: number): string {
  return `${now.toISOString().slice(0, 10).replaceAll('-', '')}-${String(release)}`;
}
