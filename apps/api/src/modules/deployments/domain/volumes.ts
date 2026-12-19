import { type ShipkeepConfig, volumePath } from '@shipkeep/config-schema';
import { ConflictError, type PlacementRejection } from '@shipkeep/domain';

/**
 * The size a volume is recorded with: what placement will reserve for it (ADR 0038, section 9).
 * `volumes[].size` comes with that reservation (M5.0d).
 */
export const DEFAULT_VOLUME_BYTES = 5 * 2 ** 30;

/** A volume of an application as stored, attached or not. */
export interface StoredVolume {
  readonly id: string;
  /** `volumes[].name`: a release finds its volumes again by it. */
  readonly name: string;
  readonly dockerName: string;
  /** The server that holds its data; it never changes. */
  readonly nodeId: string;
  readonly serverName: string;
  readonly serverRemoved: boolean;
  /** Since when no release of the application mounts it. */
  readonly detachedAt: Date | null;
  /** Since when its server is known to have it; null until that server said so. */
  readonly madeAt: Date | null;
}

/** One of a release's `volumes`, as its containers mount it. */
export interface ReleaseVolume {
  readonly name: string;
  readonly path: string;
  /** Its name in Docker, on the release's server; null until the application holds it there. */
  readonly dockerName: string | null;
  /** Its server made it before: when it is gone there, its data is too, and nothing starts. */
  readonly made: boolean;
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
): ReleaseVolume[] {
  return (config.volumes ?? []).map(({ name, path }) => {
    const found = stored.find((volume) => volume.name === name);
    const ready = found && found.nodeId === nodeId && found.detachedAt === null;
    return {
      name,
      path: volumePath(path),
      dockerName: ready ? found.dockerName : null,
      made: found !== undefined && found.madeAt !== null,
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

/**
 * What the application needs before its release mounts its volumes on `nodeId`: the entries seen
 * for the first time are created there, the detached ones attached again. Refuses a volume whose
 * data is on another server, where placement should have put the release.
 */
export function claimVolumes(
  config: ShipkeepConfig,
  stored: readonly StoredVolume[],
  nodeId: string,
): { readonly create: readonly string[]; readonly attach: readonly StoredVolume[] } {
  const named = namedVolumes(config, stored);
  if (named.some((volume) => volume.nodeId !== nodeId)) throw volumesNotThere();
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

/** What a server that holds the volumes lacks, in words; others keep their own explanation. */
const LACKS: Partial<Record<PlacementRejection, string>> = {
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
