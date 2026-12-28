import { AMBER, BLUE, GREEN, GREY, RED, type Status } from '../dashboard/format';

import type { AgentAction } from './delivery-api';

/** One line of the application's Agent actions section. Texts are English, for `| t`. */
export interface AgentActionRow {
  readonly id: string;
  /** ISO time the action was queued. */
  readonly at: string;
  readonly action: string;
  readonly server: string;
  readonly result: Status;
  /** Placeholders of the result label. */
  readonly values: Readonly<Record<string, number>>;
  /** Why the agent refused or failed it, when the API gave a reason. */
  readonly reason: string | null;
  readonly deploymentId: string | null;
}

const REASONS: Readonly<Record<NonNullable<AgentAction['reason']>, string | null>> = {
  malformed_request: 'malformed request',
  unsupported_action: 'not supported by this agent',
  stale_lease_epoch: 'lease superseded',
  invalid_input: 'invalid input',
  idempotency_conflict: 'conflicting retry',
  deadline_exceeded: 'deadline exceeded',
  action_failed: null,
  registry_denied: 'registry refused the pull',
  image_not_found: 'image not found',
  registry_unreachable: 'registry unreachable',
  registry_untrusted: 'registry certificate not trusted',
  registry_rate_limited: 'registry pull limit reached',
  registry_unavailable: 'registry error',
  disk_full: 'disk full',
  image_volume_undeclared: 'image volume not declared',
  egress_unguarded: 'egress proxy missing',
  container_name_taken: 'container name already in use',
  volume_in_use: 'volume used by a container',
  volume_missing: 'volume no longer on the server',
  upgrade_dev_build: 'development build, not upgraded',
  upgrade_not_newer: 'already on this version or a later one',
  upgrade_unit_outdated: 'service predates upgrades',
  upgrade_unverified: 'release did not verify',
  upgrade_unavailable: 'release download failed',
  upgrade_in_progress: 'another upgrade not confirmed yet',
  control_plane_elsewhere: 'no control plane on this server',
  control_plane_by_hand: 'upgrade by hand once first',
  control_plane_invalid_bundle: 'incomplete release',
  control_plane_not_running: 'control plane not answering',
  control_plane_same_release: 'already on this version',
  control_plane_files_changed: 'files changed by hand',
  control_plane_pull_failed: 'images not downloaded',
  control_plane_older_release: 'older release',
  control_plane_no_room: 'no room to copy the database',
  control_plane_postgres_major: 'another major version of PostgreSQL',
  control_plane_other_files: 'other Compose files in use',
  control_plane_copy_failed: 'database not copied',
  control_plane_migration_failed: 'migration failed, put back',
  control_plane_check_failed: 'new version silent, put back',
  control_plane_start_failed: 'new version did not open',
  control_plane_interrupted: 'cut short, put back',
  control_plane_failed: 'not put back',
  control_plane_answer: 'unknown answer of the server',
  build_failed: 'build failed',
  build_timeout: 'build took too long',
  build_no_room: 'no room on the disk for the build',
  builder_unavailable: 'builder not answering',
  database_not_ready: 'database not answering',
  database_missing: 'database not found in its container',
  database_denied: "administrator's password refused",
  copy_running: 'backup or restore running',
  dump_failed: 'dump failed',
  dump_view_broken: 'a view of the database is broken',
  dump_collection_renamed: 'collection renamed during the backup',
  dump_outlived_changes: 'backup too long for the database',
  copy_interrupted: 'interrupted by a stop of the agent',
  storage_refused: 'storage refused the backup',
  storage_full: 'no space in the bucket',
  storage_unreachable: 'storage not answering',
  storage_untrusted: 'storage certificate not trusted',
  storage_address_refused: 'storage address not allowed',
  transfer_unsigned: 'control plane out of reach',
  transfer_refused: 'backup no longer expected',
  archive_too_large: 'backup too large',
  restore_failed: 'restore failed',
  out_of_memory: 'database out of memory',
  restore_denied: 'backup needs the administrator',
  restore_no_room: 'no room to restore the backup',
  database_not_empty: 'database not empty',
  archive_missing: 'archive not in the bucket',
  archive_replaced: 'not the archive of this backup',
  archive_damaged: 'archive cut short or changed',
  volume_changed: 'volume changed during the backup',
  volume_unsupported: 'volume holds a device',
  volume_not_empty: 'volume not empty',
  archive_unsafe: 'unsafe archive',
  pause_failed: 'container not paused',
  pause_too_long: 'pause too long',
  scratch_refused: 'not a scratch volume',
  command_not_found: 'command not in the image',
  command_not_executable: 'command not executable',
  health_exited: 'stopped before it was healthy',
  health_refused: 'nothing answers on its port',
  health_refused_80: 'nothing answers on its port, 80 does',
  health_refused_3000: 'nothing answers on its port, 3000 does',
  health_refused_4000: 'nothing answers on its port, 4000 does',
  health_refused_4321: 'nothing answers on its port, 4321 does',
  health_refused_5000: 'nothing answers on its port, 5000 does',
  health_refused_8000: 'nothing answers on its port, 8000 does',
  health_refused_8080: 'nothing answers on its port, 8080 does',
  health_refused_8888: 'nothing answers on its port, 8888 does',
  health_timeout: 'health check unanswered',
  health_not_found: 'health check path not found',
  health_client_error: 'health check answered 4xx',
  health_server_error: 'health check answered 5xx',
  health_no_port: 'no single port to check',
  health_unsteady: 'health check not steady in time',
  unknown: 'unknown error',
};

/** Why an agent refused or failed an action, in a few words; null when it gave no known reason. */
export const reasonText = (reason: AgentAction['reason']): string | null =>
  reason ? REASONS[reason] : null;

/** `startContainer` → `StartContainer`, the name in the closed action list (SPEC 3.3). */
export function actionName(kind: string): string {
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** dd/MM HH:mm:ss: the actions of one deployment are seconds apart. */
export function timestamp(at: string): string {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getDate())}/${two(date.getMonth() + 1)} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

export function agentActionRow(action: AgentAction): AgentActionRow {
  const { result, values } = outcome(action);
  return {
    id: action.id,
    at: action.createdAt,
    action: actionName(action.kind),
    server: action.nodeName,
    result,
    values,
    reason: reasonText(action.reason),
    deploymentId: action.deploymentId,
  };
}

function outcome(action: AgentAction): { result: Status; values: Record<string, number> } {
  const plain = (label: string, color: string) => ({ result: { label, color }, values: {} });
  switch (action.outcome) {
    case 'succeeded': {
      // The action ran, but what it checked did not pass: the deployment fails on it.
      if (action.result?.healthy === false) return plain('unhealthy', RED);
      const code = action.result?.exitCode;
      if (typeof code === 'number' && code !== 0)
        return { result: { label: 'exit code {code}', color: RED }, values: { code } };
      return plain('ok', GREEN);
    }
    case 'refused':
      return plain('refused', AMBER);
    case 'failed':
      return plain('failed', RED);
    case 'expired':
      return plain('expired', RED);
    case 'cancelled':
      return plain('cancelled', GREY);
    case 'compensated':
      return plain('undone', GREY);
    default:
      return plain(action.state === 'queued' ? 'queued' : 'running', BLUE);
  }
}

/** The label of why an agent refused or failed an action; null when there is nothing to add. */
export function actionReasonLabel(reason: NonNullable<AgentAction['reason']>): string | null {
  return REASONS[reason];
}
