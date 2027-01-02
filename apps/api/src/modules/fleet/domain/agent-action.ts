/** Lifecycle of a queued agent action (PLAN M1.4a2). Agent states mirror SPEC 3.4. */
export const AGENT_ACTION_STATES = [
  'queued',
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'compensating',
  'compensated',
  'expired',
] as const;
export type AgentActionState = (typeof AGENT_ACTION_STATES)[number];

const terminal: ReadonlySet<AgentActionState> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'compensated',
  'expired',
]);

/** Terminal states never change again, whatever a late or replayed update says. */
export function isTerminalAction(state: AgentActionState): boolean {
  return terminal.has(state);
}

/**
 * The kinds with nothing to undo on their server: once expired, they are not sent again, as every
 * other expired action is until its agent says how it ended (#484).
 */
export const WITHOUT_RECOVERY = ['configureDatabase', 'restoreDatabase', 'restoreVolume'] as const;

/**
 * Whether an action has ended for good: no server is sent it again. An expired one still is, whole,
 * until its agent answers: its journal knows it by the hash of everything it was sent.
 */
export function isOver(action: Pick<AgentActionRecord, 'kind' | 'state' | 'error'>): boolean {
  if (action.state !== 'expired') return isTerminalAction(action.state);
  return action.error !== null || (WITHOUT_RECOVERY as readonly string[]).includes(action.kind);
}

export const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** Longest deadline a queued action may have. */
export const MAX_ACTION_LIFETIME_MS = 24 * 3600_000;

export interface AgentActionRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly nodeId: string;
  readonly kind: string;
  readonly idempotencyKey: string;
  /** Plaintext ActionRequest (action only) in protobuf binary; encrypted at rest by the store. */
  readonly payload: Uint8Array;
  /** Whether the payload still holds a secret, which leaves it once the action is over. */
  readonly holdsSecrets: boolean;
  readonly leaseEpoch: number;
  readonly deadline: Date;
  readonly state: AgentActionState;
  readonly step: string;
  readonly attempts: number;
  readonly result: unknown;
  readonly error: string | null;
  readonly requestedBy: string | null;
  /** The application and deployment that requested the action; null for other actions. */
  readonly applicationId: string | null;
  readonly deploymentId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
}

/** An action as its history shows it: never the payload, which can carry secret values. */
export interface AgentActionEntry {
  readonly id: string;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly kind: string;
  readonly state: AgentActionState;
  readonly step: string;
  readonly attempts: number;
  readonly result: unknown;
  readonly error: string | null;
  readonly applicationId: string | null;
  readonly deploymentId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt: Date | null;
}

/** What may leave the fleet: the raw result and error are replaced by their summary. */
export interface AgentActionView extends Omit<AgentActionEntry, 'result' | 'error'> {
  readonly summary: AgentActionSummary;
}

export function actionView(entry: AgentActionEntry): AgentActionView {
  const { result, error, ...rest } = entry;
  return { ...rest, summary: summarizeAction({ state: entry.state, error, result }) };
}

export interface AgentActionChange {
  readonly state: AgentActionState;
  readonly step: string;
  readonly attempts: number;
  readonly result: unknown;
  readonly error: string | null;
  readonly at: Date;
}

/** What an action came to, for people reading its history. */
export const ACTION_OUTCOMES = [
  'in_progress',
  'succeeded',
  'refused',
  'failed',
  'expired',
  'cancelled',
  'compensated',
] as const;
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

/** Stable code for why an action failed; agents send fixed, redacted texts (SPEC 3.4). */
export const ACTION_REASONS = [
  'malformed_request',
  'unsupported_action',
  'stale_lease_epoch',
  'invalid_input',
  'idempotency_conflict',
  'deadline_exceeded',
  'action_failed',
  'registry_denied',
  'image_not_found',
  'registry_unreachable',
  'registry_untrusted',
  'registry_rate_limited',
  'registry_unavailable',
  'disk_full',
  'image_volume_undeclared',
  'egress_unguarded',
  'container_name_taken',
  'volume_in_use',
  'volume_missing',
  'upgrade_dev_build',
  'upgrade_not_newer',
  'upgrade_unit_outdated',
  'upgrade_unverified',
  'upgrade_unavailable',
  'upgrade_in_progress',
  'control_plane_elsewhere',
  'control_plane_by_hand',
  'control_plane_invalid_bundle',
  'control_plane_not_running',
  'control_plane_same_release',
  'control_plane_files_changed',
  'control_plane_pull_failed',
  'control_plane_older_release',
  'control_plane_no_room',
  'control_plane_postgres_major',
  'control_plane_other_files',
  'control_plane_copy_failed',
  'control_plane_migration_failed',
  'control_plane_check_failed',
  'control_plane_start_failed',
  'control_plane_interrupted',
  'control_plane_failed',
  'control_plane_answer',
  'build_failed',
  'build_timeout',
  'build_no_room',
  'builder_unavailable',
  'database_not_ready',
  'database_missing',
  'database_denied',
  'copy_running',
  'dump_failed',
  'dump_view_broken',
  'dump_collection_renamed',
  'dump_outlived_changes',
  'copy_interrupted',
  'storage_refused',
  'storage_full',
  'storage_unreachable',
  'storage_untrusted',
  'storage_address_refused',
  'transfer_unsigned',
  'transfer_refused',
  'archive_too_large',
  'restore_failed',
  'out_of_memory',
  'restore_denied',
  'restore_no_room',
  'database_not_empty',
  'archive_missing',
  'archive_replaced',
  'archive_damaged',
  'volume_changed',
  'volume_unsupported',
  'volume_not_empty',
  'archive_unsafe',
  'pause_failed',
  'pause_too_long',
  'scratch_refused',
  'command_not_found',
  'command_not_executable',
  'health_exited',
  'health_refused',
  'health_refused_80',
  'health_refused_3000',
  'health_refused_4000',
  'health_refused_4321',
  'health_refused_5000',
  'health_refused_8000',
  'health_refused_8080',
  'health_refused_8888',
  'health_timeout',
  'health_not_found',
  'health_client_error',
  'health_server_error',
  'health_no_port',
  'health_unsteady',
  'unknown',
] as const;
export type ActionReason = (typeof ACTION_REASONS)[number];

const AGENT_ERRORS: Readonly<Record<string, ActionReason>> = {
  'malformed action request': 'malformed_request',
  'action not supported by this agent': 'unsupported_action',
  'stale lease epoch': 'stale_lease_epoch',
  'invalid action input': 'invalid_input',
  'idempotency key reused for a different action': 'idempotency_conflict',
  'action deadline exceeded': 'deadline_exceeded',
  'action failed': 'action_failed',
  // Why a step failed, when the agent can name it (agent/internal/actions `failureTexts`).
  'registry refused the pull': 'registry_denied',
  'image not found in the registry': 'image_not_found',
  'registry unreachable from the server': 'registry_unreachable',
  'registry certificate not trusted by the server': 'registry_untrusted',
  'registry pull limit reached': 'registry_rate_limited',
  'registry answered with a server error': 'registry_unavailable',
  'no space left on the server': 'disk_full',
  // Why a StartContainer or a HealthCheck failed (SPEC 3.4).
  "the container's command is not in its image": 'command_not_found',
  "the container's command is not executable": 'command_not_executable',
  'the container stopped before it was healthy': 'health_exited',
  'nothing answers on the port the health check reaches': 'health_refused',
  // The usual port of the same container that does answer (ADR 0039, section 4).
  'nothing answers on the port the health check reaches; port 80 does': 'health_refused_80',
  'nothing answers on the port the health check reaches; port 3000 does': 'health_refused_3000',
  'nothing answers on the port the health check reaches; port 4000 does': 'health_refused_4000',
  'nothing answers on the port the health check reaches; port 4321 does': 'health_refused_4321',
  'nothing answers on the port the health check reaches; port 5000 does': 'health_refused_5000',
  'nothing answers on the port the health check reaches; port 8000 does': 'health_refused_8000',
  'nothing answers on the port the health check reaches; port 8080 does': 'health_refused_8080',
  'nothing answers on the port the health check reaches; port 8888 does': 'health_refused_8888',
  'the health check got no answer in time': 'health_timeout',
  "the health check's path answered 404 Not Found": 'health_not_found',
  "the health check's path answered with a 4xx status": 'health_client_error',
  "the health check's path answered with a 5xx status": 'health_server_error',
  'the health check has no single port to reach': 'health_no_port',
  'the health check passed, but not enough times in a row before its deadline': 'health_unsteady',
  'the image declares a volume the configuration does not mount': 'image_volume_undeclared',
  "the server's Docker does not go through its egress proxy": 'egress_unguarded',
  'a container with this name already exists on the server': 'container_name_taken',
  'a container on the server still uses the volume': 'volume_in_use',
  'the volume is not on the server any more': 'volume_missing',
  // Why an UpgradeAgent was refused or failed (ADR 0028).
  'a development build of the agent is not upgraded': 'upgrade_dev_build',
  'the agent already runs this version or a later one': 'upgrade_not_newer',
  "the agent's service predates upgrades: run the server installer with --migrate yes":
    'upgrade_unit_outdated',
  // What agents of 0.1.0-alpha.4 to alpha.7 say for the same refusal.
  "the agent's service predates upgrades: run the installer again": 'upgrade_unit_outdated',
  'the release archive did not verify': 'upgrade_unverified',
  'the release archive could not be downloaded': 'upgrade_unavailable',
  'another upgrade of the agent is not confirmed yet': 'upgrade_in_progress',
  // Why an UpgradeControlPlane was refused, or went back (ADR 0028, section 3).
  'this server does not run the control plane': 'control_plane_elsewhere',
  'this control plane was never upgraded with upgrade.sh: upgrade it by hand once':
    'control_plane_by_hand',
  "the release's bundle is not complete": 'control_plane_invalid_bundle',
  'the control plane was not running normally': 'control_plane_not_running',
  'the control plane already runs this version': 'control_plane_same_release',
  'files of the installation were changed by hand: upgrade it by hand, which says which':
    'control_plane_files_changed',
  'the images of the release could not be downloaded': 'control_plane_pull_failed',
  'the release is older than the one that runs': 'control_plane_older_release',
  'the disk has no room for a copy of the database': 'control_plane_no_room',
  'the release runs another major version of PostgreSQL, which needs its own procedure':
    'control_plane_postgres_major',
  'the installation was started with Compose files of its own: upgrade it by hand':
    'control_plane_other_files',
  'the database could not be copied; the previous version runs again': 'control_plane_copy_failed',
  'the new version did not start, or its migrations failed; the previous version runs again':
    'control_plane_migration_failed',
  'the new version did not answer; the previous version runs again': 'control_plane_check_failed',
  'the new version was checked, then did not open: see journalctl -u shipkeep-upgrade on the server':
    'control_plane_start_failed',
  'the upgrade was cut short; the previous version runs again': 'control_plane_interrupted',
  'the upgrade failed, and going back did not finish: see journalctl -u shipkeep-upgrade on the server':
    'control_plane_failed',
  'the upgrade service of the server gave an answer this agent does not know':
    'control_plane_answer',
  // Why a BuildImage failed (ADR 0030): the build's output says more.
  'the build failed: its output says why': 'build_failed',
  'the build did not finish in time': 'build_timeout',
  "the server's disk has no room for the build": 'build_no_room',
  "the server's builder does not answer": 'builder_unavailable',
  // Why a ConfigureDatabase failed (ADR 0038).
  'the database does not accept connections': 'database_not_ready',
  'the database does not exist in its container': 'database_missing',
  "the database refuses its administrator's password": 'database_denied',
  // Why a stop or a removal was refused (ADR 0038).
  'a backup or a restore of it is running': 'copy_running',
  // Why a backup failed (ADR 0038, agent/internal/transfer).
  "the database's dump failed": 'dump_failed',
  'a view of the database refers to something that no longer exists': 'dump_view_broken',
  'a collection of the database was renamed during the backup': 'dump_collection_renamed',
  'the backup lasted longer than the database keeps its changes': 'dump_outlived_changes',
  'the agent stopped during the backup or the restore': 'copy_interrupted',
  'the storage refused the backup': 'storage_refused',
  'no space in the bucket': 'storage_full',
  'the storage does not answer': 'storage_unreachable',
  "the storage's certificate is not trusted by the server": 'storage_untrusted',
  'the storage is not at an address this server may reach': 'storage_address_refused',
  "the control plane gave no address for the backup's parts": 'transfer_unsigned',
  "the control plane refused the backup's parts, or signed other ones": 'transfer_refused',
  'the backup does not fit in the parts of one upload': 'archive_too_large',
  // Why a RestoreDatabase failed (ADR 0038, section 7), beside what stops a backup.
  "the database's restore failed": 'restore_failed',
  'the database ran out of memory': 'out_of_memory',
  "the backup holds what only the engine's administrator may create": 'restore_denied',
  'the server has no room to restore the backup': 'restore_no_room',
  'the database already holds something': 'database_not_empty',
  'the archive is not in the bucket': 'archive_missing',
  "the archive in the bucket is not this backup's": 'archive_replaced',
  'the archive is cut short, or was changed': 'archive_damaged',
  // Why a BackupVolume or a RestoreVolume failed (ADR 0038, sections 6 and 7), beside the above.
  'the volume changed while it was backed up': 'volume_changed',
  'the volume holds something no backup keeps, such as a device': 'volume_unsupported',
  'the volume already holds something': 'volume_not_empty',
  'the backup holds something no volume may': 'archive_unsafe',
  'the container could not be paused': 'pause_failed',
  'the backup took longer than a container may stay paused': 'pause_too_long',
  // Why a volume or the container of a restore test was refused (ADR 0038, section 7).
  'a scratch volume is for restore tests alone, and no other goes without a confirmation':
    'scratch_refused',
};
/** The causes of a failed step: the only reasons an undone (compensated) action is given. */
const STEP_CAUSES: ReadonlySet<ActionReason> = new Set([
  'registry_denied',
  'image_not_found',
  'registry_unreachable',
  'registry_untrusted',
  'registry_rate_limited',
  'registry_unavailable',
  'disk_full',
  'image_volume_undeclared',
  'egress_unguarded',
  'container_name_taken',
  'volume_in_use',
  'volume_missing',
  'upgrade_dev_build',
  'upgrade_not_newer',
  'upgrade_unit_outdated',
  'upgrade_unverified',
  'upgrade_unavailable',
  'upgrade_in_progress',
  'control_plane_elsewhere',
  'control_plane_by_hand',
  'control_plane_invalid_bundle',
  'control_plane_not_running',
  'control_plane_same_release',
  'control_plane_files_changed',
  'control_plane_pull_failed',
  'control_plane_older_release',
  'control_plane_no_room',
  'control_plane_postgres_major',
  'control_plane_other_files',
  'control_plane_copy_failed',
  'control_plane_migration_failed',
  'control_plane_check_failed',
  'control_plane_start_failed',
  'control_plane_interrupted',
  'control_plane_failed',
  'control_plane_answer',
  'build_failed',
  'build_timeout',
  'build_no_room',
  'builder_unavailable',
  'database_not_ready',
  'database_missing',
  'database_denied',
  'copy_running',
  'dump_failed',
  'dump_view_broken',
  'dump_collection_renamed',
  'dump_outlived_changes',
  'copy_interrupted',
  'storage_refused',
  'storage_full',
  'storage_unreachable',
  'storage_untrusted',
  'storage_address_refused',
  'transfer_unsigned',
  'transfer_refused',
  'archive_too_large',
  'restore_failed',
  'out_of_memory',
  'restore_denied',
  'restore_no_room',
  'database_not_empty',
  'archive_missing',
  'archive_replaced',
  'archive_damaged',
  'volume_changed',
  'volume_unsupported',
  'volume_not_empty',
  'archive_unsafe',
  'pause_failed',
  'pause_too_long',
  'scratch_refused',
  'command_not_found',
  'command_not_executable',
  'health_exited',
  'health_refused',
  'health_refused_80',
  'health_refused_3000',
  'health_refused_4000',
  'health_refused_4321',
  'health_refused_5000',
  'health_refused_8000',
  'health_refused_8080',
  'health_refused_8888',
  'health_timeout',
  'health_not_found',
  'health_client_error',
  'health_server_error',
  'health_no_port',
  'health_unsteady',
]);

/**
 * The reason behind the error text of an unsuccessful action. A text the control plane does not
 * know is `unknown`: nothing an agent sent is ever repeated. Own-property lookup only, so a text
 * such as `constructor` is unknown too.
 */
export function actionReason(error: string | null): ActionReason {
  if (error === null) return 'action_failed';
  return Object.hasOwn(AGENT_ERRORS, error) ? (AGENT_ERRORS[error] ?? 'unknown') : 'unknown';
}

/** The fixed text of a reason, as agents send it; null for a reason without one. */
export function reasonText(reason: ActionReason): string | null {
  for (const [text, known] of Object.entries(AGENT_ERRORS)) if (known === reason) return text;
  return null;
}
/** The agent refused these before journaling anything: nothing ran on the node. */
const REFUSALS: ReadonlySet<ActionReason> = new Set([
  'malformed_request',
  'unsupported_action',
  'stale_lease_epoch',
  'invalid_input',
  'idempotency_conflict',
]);

/** The fields of a typed result that are safe to show; never logs, outputs or errors. */
export type ActionResultSummary =
  | { readonly type: 'container'; readonly containerId: string }
  | { readonly type: 'image'; readonly imageDigest: string }
  | { readonly type: 'health_check'; readonly healthy: boolean }
  | { readonly type: 'release_task'; readonly exitCode: number }
  | { readonly type: 'transfer' }
  | { readonly type: 'facts' };

export interface AgentActionSummary {
  readonly outcome: ActionOutcome;
  readonly reason: ActionReason | null;
  readonly result: ActionResultSummary | null;
}

const CONTAINER_ID = /^[a-f0-9]{12,64}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const INT32 = 2 ** 31;

/**
 * Outcome, reason and result of an action as they may be shown. Error texts are mapped to codes
 * and results reduced to validated fields, so nothing the agent sent is echoed verbatim.
 */
export function summarizeAction(action: {
  readonly state: AgentActionState;
  readonly error: string | null;
  readonly result: unknown;
}): AgentActionSummary {
  switch (action.state) {
    case 'succeeded':
      return { outcome: 'succeeded', reason: null, result: summarizeResult(action.result) };
    case 'failed': {
      const reason = actionReason(action.error);
      return { outcome: REFUSALS.has(reason) ? 'refused' : 'failed', reason, result: null };
    }
    case 'compensated': {
      // A step failed and was undone: the reason is its cause, when the agent named one.
      const reason = actionReason(action.error);
      return {
        outcome: 'compensated',
        reason: STEP_CAUSES.has(reason) ? reason : null,
        result: null,
      };
    }
    case 'expired':
    case 'cancelled':
      return { outcome: action.state, reason: null, result: null };
    default:
      return { outcome: 'in_progress', reason: null, result: null };
  }
}

function summarizeResult(result: unknown): ActionResultSummary | null {
  if (!isObject(result)) return null;
  const { containerId, imageDigest, buildImage, healthCheck, releaseTask, transfer, facts } =
    result;
  if (typeof containerId === 'string')
    return CONTAINER_ID.test(containerId) ? { type: 'container', containerId } : null;
  if (imageDigest !== undefined) return image(imageDigest);
  if (isObject(buildImage)) return image(buildImage['imageDigest']);
  if (isObject(healthCheck)) {
    const healthy = healthCheck['healthy'] ?? false;
    return typeof healthy === 'boolean' ? { type: 'health_check', healthy } : null;
  }
  if (isObject(releaseTask)) {
    const exitCode = releaseTask['exitCode'] ?? 0;
    return typeof exitCode === 'number' &&
      Number.isInteger(exitCode) &&
      exitCode >= -INT32 &&
      exitCode < INT32
      ? { type: 'release_task', exitCode }
      : null;
  }
  if (isObject(transfer)) return { type: 'transfer' };
  if (isObject(facts)) return { type: 'facts' };
  return null;
}

function image(digest: unknown): ActionResultSummary | null {
  return typeof digest === 'string' && DIGEST.test(digest)
    ? { type: 'image', imageDigest: digest }
    : null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
