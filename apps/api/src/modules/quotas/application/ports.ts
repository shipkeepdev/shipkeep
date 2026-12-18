import type { Limit, OrganizationQuota, QuotaLimits, QuotaOverrides } from '../domain/quota';

export const QUOTA_DEFAULTS = Symbol('QuotaDefaults');
/**
 * The installation's limits (ADR 0037): `SHIPKEEP_QUOTA_*`, `SHIPKEEP_MAX_OWNED_ORGANIZATIONS` and
 * `SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY`, each null when unset.
 */
export interface QuotaDefaults {
  readonly organization: QuotaLimits;
  readonly ownedOrganizations: Limit;
  readonly organizationsPerNetworkPerDay: Limit;
}

export const QUOTA_TRANSACTION = Symbol('QuotaTransaction');
export interface QuotaTransaction {
  run<T>(work: () => Promise<T>): Promise<T>;
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
  /** The account's own memberships only (PrismaUnitOfWork.runAccountDiscovery). */
  runAccountDiscovery<T>(userId: string, work: () => Promise<T>): Promise<T>;
}

/** What is measured of an organization rather than counted. */
export interface StoredUsage {
  readonly registryBytes: number;
  readonly registryMeasuredAt: Date | null;
  /** `YYYY-MM-DD`, the UTC day `logBytes` counts; null before any log. */
  readonly logDay: string | null;
  readonly logBytes: number;
  /** When a day's log volume was last reached. */
  readonly logVolumeReachedAt: Date | null;
}

export const QUOTA_STORE = Symbol('QuotaStore');
/** Every method runs under `runTenant` of the organization it names. */
export interface QuotaStore {
  /** Whether the organization exists. */
  exists(organizationId: string): Promise<boolean>;
  overrides(organizationId: string): Promise<QuotaOverrides>;
  /** Sets or clears (null) one override; answers the one it replaced. */
  setOverride(
    organizationId: string,
    quota: OrganizationQuota,
    value: number | null,
    now: Date,
  ): Promise<number | null>;
  /** Until the transaction ends, no other one checks this quota of the organization. */
  lock(organizationId: string, quota: OrganizationQuota): Promise<void>;
  /** The organization's servers that are not removed. */
  serversInUse(organizationId: string): Promise<number>;
  /** Deployments created since `since` that the quota counts: no rollback, stop or maintenance. */
  deploymentsSince(organizationId: string, since: Date): Promise<number>;
  usage(organizationId: string): Promise<StoredUsage | undefined>;
  setRegistryBytes(organizationId: string, bytes: number, at: Date): Promise<void>;
  /** Adds bytes to `day`'s count: a later day replaces an earlier one, an earlier one is ignored. */
  addLogBytes(organizationId: string, day: string, bytes: number, now: Date): Promise<void>;
  /** Records that `day`'s log volume was reached at `at`: true the first time that day. */
  logVolumeReached(organizationId: string, day: string, at: Date): Promise<boolean>;
}

export const QUOTA_WINDOWS = Symbol('QuotaWindows');
/**
 * Fixed windows, each stored under a SHA-256 of its key like the identity limits: what a client
 * network created, the refusals already audited. Tenant scope or none.
 */
export interface QuotaWindows {
  /**
   * Counts one hit unless the key's window holds `limit` already. A window that has ended starts
   * again, until `endsAt`.
   */
  claim(
    key: string,
    limit: number,
    endsAt: Date,
    now: Date,
  ): Promise<{ readonly allowed: boolean; readonly hits: number; readonly windowEndsAt: Date }>;
}

export const ACCOUNT_LIMIT_STORE = Symbol('AccountLimitStore');
export interface AccountLimitStore {
  /**
   * Under `runAccountDiscovery(userId)`: the organizations the account owns, `except` left out.
   * A count only: nothing of its memberships reaches a caller but whether a limit is reached.
   */
  ownedOrganizations(userId: string, except?: string): Promise<number>;
  /** The account's own limit, null for the installation's. */
  override(userId: string): Promise<number | null>;
  /** Sets or clears (null) it; answers the one it replaced. `account_not_found` for no account. */
  setOverride(userId: string, value: number | null, now: Date): Promise<number | null>;
}

/**
 * The pg-boss queue of registry measures (ADR 0037): `{ organizationId }` measures one
 * organization, after its push; `{ all: true }` every organization, after the daily retention run.
 */
export const REGISTRY_USAGE_QUEUE = 'registry-usage';
