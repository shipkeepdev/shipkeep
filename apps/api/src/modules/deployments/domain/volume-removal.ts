import { ConflictError } from '@shipkeep/domain';

import {
  type ActionReason,
  actionReason,
  type AgentActionState,
  isTerminalAction,
} from '../../fleet/domain/agent-action';

import type { OwnedVolume } from './volumes';

/** The action that was last asked to remove a volume's data, as its server left it. */
export interface RemovalAsked {
  readonly askedAt: Date;
  readonly deadline: Date;
  readonly state: AgentActionState;
  readonly error: string | null;
}

/** The removal of a volume's data, from when it is asked until its record goes with the data. */
export interface VolumeRemoval {
  /** `requested` until the server answers, `failed` when the data may still be there. */
  readonly state: 'requested' | 'failed';
  readonly askedAt: Date;
  readonly reason: ActionReason | null;
}

/**
 * Where the removal of a volume stands at `now`. A removal that succeeded took the record with it.
 * An action is marked expired while its server is connected only, so its deadline counts too.
 */
export function volumeRemoval(asked: RemovalAsked | null, now: Date): VolumeRemoval | null {
  if (!asked) return null;
  const { askedAt, deadline, state, error } = asked;
  if (!isTerminalAction(state) && now < deadline)
    return { state: 'requested', askedAt, reason: null };
  const late = !isTerminalAction(state) || (state === 'expired' && error === null);
  return { state: 'failed', askedAt, reason: late ? 'deadline_exceeded' : actionReason(error) };
}

/**
 * Refuses the removal of a volume that something uses, or that its server cannot remove now
 * (ADR 0038, section 8). On a server that was removed nothing can be asked: only its record goes.
 */
export function refuseRemoval(
  volume: OwnedVolume,
  server: {
    readonly ready: boolean;
    readonly copying: boolean;
    readonly restoring: boolean;
  },
  now: Date,
): void {
  if (volume.detachedAt === null)
    throw new ConflictError(
      'volume_attached',
      volume.database
        ? `The database ${volume.database.name} uses this volume: its data goes with the database.`
        : `The application ${volume.application?.name ?? ''} uses this volume. Remove it from its configuration and deploy, or delete the application, before deleting its data.`,
    );
  // Its data comes from a backup now, or serves again when the restored one does not run.
  if (server.restoring)
    throw new ConflictError(
      'volume_restoring',
      'A restore uses this volume. Delete its data once the restore has ended.',
    );
  if (volume.serverRemoved) return;
  if (volumeRemoval(volume.removal, now)?.state === 'requested')
    throw new ConflictError('volume_removal_requested', 'This volume is already being deleted.');
  if (server.copying)
    throw new ConflictError(
      'volume_being_copied',
      'A copy of this volume is under way. Delete its data once the copy has ended.',
    );
  if (!server.ready)
    throw new ConflictError(
      'server_not_connected',
      `The server ${volume.serverName} is not connected, and only it can delete this data. Try again once it is back.`,
    );
}
