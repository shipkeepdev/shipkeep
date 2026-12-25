// Durable external operations (ADR 0036): a change made outside PostgreSQL, such as a tag deleted
// from the registry, recorded before it is made and audited once after, whatever fails between.

/** The kinds of change an operation can make outside PostgreSQL (a closed list). */
export type OperationKind =
  | 'registry_tag_deletion'
  | 'repository_config_change'
  // The first shipkeep.yml of an application deployed in one click (ADR 0039).
  | 'repository_config_creation'
  // The steps of an organization's purge outside PostgreSQL (ADR 0037, section 8).
  | 'organization_registry_purge'
  | 'organization_metrics_purge'
  | 'organization_logs_purge'
  // The upload of a backup's archive to its bucket (ADR 0038, section 6).
  | 'backup_upload_start'
  | 'backup_upload_completion'
  | 'backup_removal'
  // The state of a deployment on its commit, on GitHub (ADR 0031, #845).
  | 'commit_status'
  // A server ordered at a provider, and its deletion there (ADR 0044).
  | 'server_order'
  | 'server_deletion';

/**
 * Where an operation stands:
 * - `pending`: recorded, the change not known to be made;
 * - `applied`: made, with its result, not yet audited;
 * - `completed`: audited once;
 * - `abandoned`: known not to have happened, audited as such;
 * - `unverified`: its outcome stayed unknowable, audited as such.
 */
export type OperationState = 'pending' | 'applied' | 'completed' | 'abandoned' | 'unverified';

/** The states an operation ends in; each is audited exactly once. */
export const ENDED: ReadonlySet<OperationState> = new Set(['completed', 'abandoned', 'unverified']);

/** An operation whose outcome could not be checked for this long ends `unverified`. */
export const UNVERIFIED_AFTER_MS = 7 * 24 * 3600 * 1000;

/**
 * How long an attempt holds the operation it applies: no other attempt applies it meanwhile. The
 * attempt stops starting changes outside before its claim lapses (CLAIM_MARGIN_MS), so another
 * attempt records a result only once the first one's client has given up on its changes. A change
 * the outside system received and carries out later still is the limit ADR 0036 documents. Past
 * the claim, the attempt is taken for lost and another may take over.
 */
export const CLAIM_MS = 30 * 60 * 1000;

/**
 * How long before its claim lapses an attempt stops starting changes outside: longer than any one
 * request outside lasts (a registry request gives up after 10 seconds), so that its client has
 * given up on each of its changes once another attempt may take over. A change the outside system
 * received and carries out later still is not fenced: ADR 0036 documents that limit.
 */
export const CLAIM_MARGIN_MS = 60 * 1000;

/** How long an ended operation is kept; the audit log keeps the history. */
export const KEPT_AFTER_END_MS = 30 * 24 * 3600 * 1000;

export interface ExternalOperation<Intent = unknown, Result = unknown> {
  readonly id: string;
  readonly organizationId: string;
  readonly kind: OperationKind;
  /** The application the change is for; null once the application is deleted. */
  readonly applicationId: string | null;
  readonly intent: Intent;
  readonly state: OperationState;
  readonly result: Result | null;
  readonly attempts: number;
  readonly createdAt: Date;
}

/**
 * The `Idempotency-Key` of the request that recorded an operation (ADR 0036, #600): the key's
 * digest, bound to its route, and the request's digest, never the key itself. Stored in the
 * intent as `replay`. The same key finds the operation; the same key with another request is
 * refused.
 */
export interface OperationReplay {
  readonly key: string;
  readonly request: string;
}

const DIGEST = /^[0-9a-f]{64}$/;

/** A stored or given replay, or undefined when it is not two SHA-256 digests in hex. */
export function operationReplay(value: unknown): OperationReplay | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { key, request } = value as Record<string, unknown>;
  if (typeof key !== 'string' || !DIGEST.test(key)) return undefined;
  if (typeof request !== 'string' || !DIGEST.test(request)) return undefined;
  return { key, request };
}

/** What a tag deletion is asked to do: the candidates are an upper bound (ADR 0036). */
export interface TagDeletionIntent {
  readonly repository: string;
  readonly candidates: readonly string[];
}

/**
 * What a tag deletion saw: each candidate deleted by this operation, kept because retention keeps
 * it now, absent when the attempt looked, or failed: its deletion was refused and the registry,
 * read again, still holds it. A tag an earlier attempt of the same operation deleted before a crash
 * reads as absent, and so does one whose deletion answered with an error but is gone: the operation
 * never claims a deletion it cannot prove, nor a failure that may not be one.
 */
export interface TagDeletionResult {
  readonly deleted: readonly string[];
  readonly kept: readonly string[];
  readonly absent: readonly string[];
  readonly failed: readonly string[];
}

/** An application's repository in the installation registry: `<organization>/<application>`. */
const REPOSITORY = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
/** A Docker tag. */
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/** The most tags the retention reads of one repository (registries' MAX_REGISTRY_TAGS). */
const MAX_TAGS = 10_000;

const tagList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= MAX_TAGS &&
  value.every((tag) => typeof tag === 'string' && TAG.test(tag)) &&
  new Set(value).size === value.length;

/** A stored tag deletion intent, or undefined when it is not one this control plane writes. */
export function tagDeletionIntent(value: unknown): TagDeletionIntent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { repository, candidates } = value as Record<string, unknown>;
  if (typeof repository !== 'string' || !REPOSITORY.test(repository) || !tagList(candidates))
    return undefined;
  return { repository, candidates };
}

/** A stored tag deletion result, or undefined when it is not one this control plane writes. */
export function tagDeletionResult(value: unknown): TagDeletionResult | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { deleted, kept, absent, failed } = value as Record<string, unknown>;
  if (!tagList(deleted) || !tagList(kept) || !tagList(absent) || !tagList(failed)) return undefined;
  return { deleted, kept, absent, failed };
}

/** Whether an operation that still fails has waited long enough to end unverified. */
export function overdue(operation: Pick<ExternalOperation, 'createdAt'>, now: Date): boolean {
  return now.getTime() - operation.createdAt.getTime() >= UNVERIFIED_AFTER_MS;
}
