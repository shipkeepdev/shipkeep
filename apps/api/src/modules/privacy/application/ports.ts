import type { PurgeOutcome } from '../domain/privacy';

/** An organization the account owns, as the sole-owner refusal names it. */
export interface OwnedOrganization {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export const ACCOUNT_DELETION_STORE = Symbol('AccountDeletionStore');
/**
 * Deletion and export of an account. Methods run inside the caller's transaction, in the scope
 * each one names: the account's own (`account`), an organization's (`tenant`), or none.
 */
export interface AccountDeletionStore {
  /** A transaction of its own, joining one already open. */
  transaction<T>(work: () => Promise<T>): Promise<T>;
  /** The account's status, its row locked until the transaction ends; null when unknown. */
  lockAccount(userId: string): Promise<string | null>;
  /** The account's own scope: its memberships and organizations, its confirmations. */
  account<T>(userId: string, work: () => Promise<T>): Promise<T>;
  /** An organization's tenant scope. */
  tenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
  /** The organizations the account owns, in id order. Account scope. */
  ownedOrganizations(userId: string): Promise<OwnedOrganization[]>;
  /**
   * Tenant scope. Locks the organization until the transaction ends, so that two owners asking at
   * once cannot both leave it, and says whether it keeps an owner other than this account whose
   * account is not being deleted, and whether the organization is being deleted itself.
   */
  ownership(
    organizationId: string,
    userId: string,
  ): Promise<{ readonly otherOwner: boolean; readonly deleting: boolean }>;
  /**
   * The time of a deletion request, read by the database once it holds the lock that orders the
   * request with a backup's start (ADR 0037, section 8): shared, until the transaction ends. Call
   * it in the transaction that marks the account `deleting`, just before, and date the request
   * with it: a backup that began after it holds the request.
   */
  requestTime(): Promise<Date>;
  /**
   * The account becomes `deleting` until `purgeAt`, asked at `requestedAt` (`requestTime`). Its
   * security version advances, and every session, API token and pending link ends. No scope.
   */
  markDeleting(userId: string, purgeAt: Date, requestedAt: Date): Promise<void>;
  /**
   * Takes the account's export slot: true and recorded when its last export is older than
   * `since`, or none; false otherwise. No scope.
   */
  claimExport(userId: string, since: Date, now: Date): Promise<boolean>;
  /** When the account last exported; null when never. No scope. */
  lastExport(userId: string): Promise<Date | null>;
  /** The address of an active account, the name its deletion is confirmed with; null otherwise. */
  activeEmail(userId: string): Promise<string | null>;
}

/** The account as its export shows it: never a hash, a seed or a secret. */
export interface AccountProfile {
  readonly id: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly status: string;
  readonly emailVerifiedAt: Date | null;
  readonly createdAt: Date;
  readonly secondFactor: { readonly enabled: boolean; readonly enabledAt: Date | null };
  readonly recoveryCodesLeft: number;
}

export interface ExportedSession {
  readonly id: string;
  readonly ip: string;
  readonly userAgent: string;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
}

export interface ExportedApiToken {
  readonly id: string;
  readonly name: string;
  readonly scopes: unknown;
  readonly organizationId: string | null;
  readonly projectId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly lastUsedAt: Date | null;
}

export interface ExportedMembership {
  readonly organizationId: string;
  readonly organizationName: string;
  readonly organizationSlug: string;
  readonly role: string;
  readonly createdAt: Date;
}

/** A version of the terms the account accepted (ADR 0037, section 9). */
export interface ExportedAcceptance {
  readonly document: string;
  readonly version: string;
  readonly acceptedAt: Date;
}

export interface ExportedEvent {
  readonly id: string;
  readonly organizationId: string | null;
  readonly actorKind: string;
  readonly actorId: string | null;
  readonly ip: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly metadata: unknown;
  readonly createdAt: Date;
}

export const ACCOUNT_EXPORT_STORE = Symbol('AccountExportStore');
/** Reads of an account's export. Each runs in a short transaction of its own. */
export interface AccountExportStore {
  profile(userId: string): Promise<AccountProfile | null>;
  /** Sessions after `after` (an id), in id order, at most `limit`. */
  sessions(userId: string, after: string | undefined, limit: number): Promise<ExportedSession[]>;
  apiTokens(userId: string, after: string | undefined, limit: number): Promise<ExportedApiToken[]>;
  memberships(userId: string): Promise<ExportedMembership[]>;
  /** The versions of the terms it accepted, oldest first. */
  legalAcceptances(userId: string): Promise<ExportedAcceptance[]>;
  /** The account's own events (no organization), after `after`, in id order. */
  events(userId: string, after: string | undefined, limit: number): Promise<ExportedEvent[]>;
}

export const PURGE_STORE = Symbol('PurgeStore');
/** What the purge reads and calls; the purge function itself does the work (ADR 0037). */
export interface PurgeStore {
  /** Accounts whose purge is due at `now`, oldest due first, at most `limit`. */
  dueAccounts(now: Date, limit: number): Promise<string[]>;
  /** Calls the purge function for one account. */
  purgeAccount(userId: string): Promise<PurgeOutcome>;
  /** Organizations whose purge is due at `now`, with when their deletion was asked. */
  dueOrganizations(
    now: Date,
    limit: number,
  ): Promise<{ readonly id: string; readonly deletionRequestedAt: Date }[]>;
  /** Calls the purge function for one organization, once its steps outside completed. */
  purgeOrganization(organizationId: string): Promise<PurgeOutcome>;
}

/** A queued deployment the deletion of its organization cancelled. */
export interface CancelledDeployment {
  readonly id: string;
  readonly applicationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly releaseId: string;
}

/** Where an organization's deletion stands: all null when it is not being deleted. */
export interface OrganizationDeletionState {
  readonly slug: string;
  readonly deletionRequestedAt: Date | null;
  readonly purgeAt: Date | null;
  /** When its purge began: nobody cancels it from then on. */
  readonly purgeStartedAt: Date | null;
}

export const ORGANIZATION_DELETION_STORE = Symbol('OrganizationDeletionStore');
/** The deletion of an organization (#255). Every method but `tenant` runs in its tenant scope. */
export interface OrganizationDeletionStore {
  tenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
  /** The organization's state, locked until the transaction ends; null when it does not exist. */
  lock(organizationId: string): Promise<OrganizationDeletionState | null>;
  /** Its state, unlocked. */
  state(organizationId: string): Promise<OrganizationDeletionState | null>;
  /** Its servers enrolled and not removed. */
  enrolledServers(organizationId: string): Promise<number>;
  /** Cancels its queued deployments, which have not started, and answers them. */
  cancelQueuedDeployments(organizationId: string, now: Date): Promise<CancelledDeployment[]>;
  /** In its scope: the time of the deletion request, under the backup gate's lock (`requestTime`). */
  requestTime(): Promise<Date>;
  /** In its scope: `deleting` until `purgeAt`, asked at `requestedAt` (`requestTime`). */
  markDeleting(organizationId: string, purgeAt: Date, requestedAt: Date): Promise<void>;
  cancelDeletion(organizationId: string, now: Date): Promise<void>;
  /** In its scope, on the locked organization: its purge began. */
  markPurgeStarted(organizationId: string, now: Date): Promise<void>;
}

export const BACKUP_RECORD_STORE = Symbol('BackupRecordStore');
/** One run of a backup: its id, which its success names, and when it began. */
export interface BackupRun {
  readonly id: string;
  readonly startedAt: Date;
}

/** The runs of the installation's backups, through the database's functions (ADR 0037). */
export interface BackupRecordStore {
  transaction<T>(work: () => Promise<T>): Promise<T>;
  /** Records a run that begins now; answers its id and its start. */
  started(): Promise<BackupRun>;
  /**
   * Marks that run, and only it, succeeded: its start, or null, marking nothing, when it is
   * unknown, marked already, or began more than a day ago.
   */
  succeeded(runId: string): Promise<Date | null>;
}

/**
 * The kinds of record an organization's export holds, in the order it writes them (#710). Each
 * is read page by page, in id order, each page in a short tenant transaction of its own.
 */
export const EXPORT_RECORDS = [
  'organization',
  'quota',
  'usage',
  'dpa_acceptance',
  'member',
  'project',
  'environment',
  'role_binding',
  'application',
  'secret',
  'registry_credential',
  'backup_target',
  'server_provider',
  'server_order',
  'github_app',
  'release',
  'deployment',
  'domain',
  'server',
  'volume',
  'database',
  'database_login',
  'backup_schedule',
  'backup',
  'restore',
  'restore_test',
  'audit_event',
] as const;
export type ExportRecord = (typeof EXPORT_RECORDS)[number];

export const ORGANIZATION_EXPORT_STORE = Symbol('OrganizationExportStore');
/** Reads of an organization's export (#710). Never a secret value, a hash or a key. */
export interface OrganizationExportStore {
  /**
   * Up to `limit` records of the kind after the record `after` (its id), in id order, as plain
   * JSON objects with their `id`. Runs its own short tenant transaction.
   */
  page(
    organizationId: string,
    kind: ExportRecord,
    after: string | undefined,
    limit: number,
  ): Promise<readonly ({ readonly id: string } & Record<string, unknown>)[]>;
  /** Takes the organization's export slot, as an account's (tenant scope, no transaction). */
  claimExport(organizationId: string, since: Date, now: Date): Promise<boolean>;
  lastExport(organizationId: string): Promise<Date | null>;
}
