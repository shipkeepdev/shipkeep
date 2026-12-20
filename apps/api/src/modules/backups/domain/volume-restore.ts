import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { ConflictError, DomainError, InvalidInputError } from '@shipkeep/domain';

import type { StoredVolume } from '../../deployments/domain/volumes';

/** The volumes of an application that a person restores in place, and on which server. */
export interface VolumeRestoreRequest {
  readonly volumes: readonly { readonly name: string; readonly backupId: string }[];
  /** Where the application then runs; the server of its data when left out. */
  readonly serverId?: string | undefined;
}

/**
 * The server that gets the data. An application runs on one server with all its volumes: going to
 * another one, it takes each of them from a backup, or leaves one behind, which is refused.
 */
export function restoringServer(
  config: ShipkeepConfig,
  stored: readonly StoredVolume[],
  { volumes, serverId }: VolumeRestoreRequest,
): string {
  const declared = (config.volumes ?? []).map(({ name }) => name);
  const asked = volumes.map(({ name }) => name);
  const unknown = asked.find((name) => !declared.includes(name));
  if (unknown !== undefined)
    throw new InvalidInputError(
      'volume_not_in_release',
      `The release that serves has no volume named ${unknown}.`,
      { volumes: declared },
    );
  if (new Set(asked).size !== asked.length)
    throw new InvalidInputError('volume_named_twice', 'Give one backup for each volume.');
  const attached = stored.filter(({ name }) => declared.includes(name));
  const current = attached.at(0);
  if (serverId === undefined && (!current || current.serverRemoved))
    throw new ConflictError(
      'restore_needs_server',
      'The server of this application’s data was removed, or never had any: choose the server to restore on.',
    );
  const server = serverId ?? current?.nodeId ?? '';
  const behind = attached.filter(({ name, nodeId }) => nodeId !== server && !asked.includes(name));
  if (behind.length)
    throw new ConflictError(
      'volumes_left_behind',
      `On another server, the application would start without ${behind.map(({ name }) => name).join(', ')}: give a backup of every volume it has.`,
      { volumes: behind.map(({ name }) => name) },
    );
  return server;
}

/** What a restored volume is called until the application runs on it: never a name of the file's. */
export function beside(name: string, volumeId: string): string {
  return `${name}-restored-${volumeId.slice(-6)}`;
}

/** A restore in place is a deployment too: whoever asks for it may run one. */
export class RestoreNeedsDeployError extends DomainError {
  readonly kind = 'forbidden' as const;
  readonly code = 'restore_needs_deploy';

  constructor() {
    super('Restoring the data of an application deploys it again: it takes deploy.run as well.');
  }
}

/** Why a restore of volumes failed, in fixed words. */
export function deploymentFailed(cancelled: boolean): string {
  return cancelled
    ? 'The deployment that brought the data back was cancelled. The application runs on the data it had.'
    : 'The deployment that brought the data back failed, and says why. The application runs on the data it had.';
}
