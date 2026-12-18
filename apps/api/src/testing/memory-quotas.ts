import type { DomainEvent } from '@shipkeep/domain';

import { DomainEventBus } from '../platform/events/domain-event-bus';
import { type OrganizationQuota, UNLIMITED } from '../modules/quotas/domain/quota';

import type {
  AccountLimitStore,
  QuotaDefaults,
  QuotaStore,
  QuotaTransaction,
  QuotaWindows,
  StoredUsage,
} from '../modules/quotas/application/ports';

export const ORG = '018f0000-0000-7000-8000-0000000000a1';
export const OTHER_ORG = '018f0000-0000-7000-8000-0000000000a2';
export const USER = '018f0000-0000-7000-8000-0000000000b1';

/** In-memory quotas of organizations, and what each call saw. */
export interface QuotaWorld {
  readonly settings: QuotaDefaults;
  readonly store: QuotaStore;
  readonly windows: QuotaWindows;
  readonly accounts: AccountLimitStore;
  readonly transaction: QuotaTransaction;
  readonly events: DomainEventBus;
  readonly published: DomainEvent[];
  readonly overrides: Map<string, Partial<Record<OrganizationQuota, number>>>;
  readonly servers: Map<string, number>;
  readonly deployments: Map<string, Date[]>;
  readonly usage: Map<string, StoredUsage>;
  readonly owned: Map<string, string[]>;
  readonly accountOverrides: Map<string, number>;
  readonly locks: string[];
  readonly scopes: string[];
  readonly reads: { overrides: number };
  readonly organizations: Set<string>;
  setStoreDown(down: boolean): void;
  setAuditDown(down: boolean): void;
}

/** In-memory quotas of organizations, with what each call saw, for unit tests. */
export function quotaWorld(defaults: Partial<QuotaDefaults> = {}): QuotaWorld {
  const settings: QuotaDefaults = {
    organization: { ...UNLIMITED },
    ownedOrganizations: null,
    organizationsPerNetworkPerDay: null,
    ...defaults,
  };
  const overrides = new Map<string, Partial<Record<OrganizationQuota, number>>>();
  const servers = new Map<string, number>();
  const deployments = new Map<string, Date[]>();
  const usage = new Map<string, StoredUsage>();
  const locks: string[] = [];
  const scopes: string[] = [];
  const reads = { overrides: 0 };
  const organizations = new Set([ORG, OTHER_ORG]);
  let storeDown = false;
  const fail = () => {
    if (storeDown) throw new Error('store down: secret detail');
  };
  const stored = (organizationId: string): StoredUsage =>
    usage.get(organizationId) ?? {
      registryBytes: 0,
      registryMeasuredAt: null,
      logDay: null,
      logBytes: 0,
      logVolumeReachedAt: null,
    };

  const store: QuotaStore = {
    exists: (organizationId) => Promise.resolve(organizations.has(organizationId)),
    overrides: (organizationId) => {
      fail();
      reads.overrides++;
      return Promise.resolve({ ...overrides.get(organizationId) });
    },
    setOverride: (organizationId, quota, value) => {
      fail();
      const own = { ...overrides.get(organizationId) };
      const previous = own[quota] ?? null;
      if (value === null) Reflect.deleteProperty(own, quota);
      else own[quota] = value;
      overrides.set(organizationId, own);
      return Promise.resolve(previous);
    },
    lock: (organizationId, quota) => {
      locks.push(`${organizationId}:${quota}`);
      return Promise.resolve();
    },
    serversInUse: (organizationId) => Promise.resolve(servers.get(organizationId) ?? 0),
    deploymentsSince: (organizationId, since) =>
      Promise.resolve(
        (deployments.get(organizationId) ?? []).filter((at) => at.getTime() > since.getTime())
          .length,
      ),
    usage: (organizationId) => {
      fail();
      return Promise.resolve(usage.get(organizationId));
    },
    setRegistryBytes: (organizationId, bytes, at) => {
      fail();
      usage.set(organizationId, {
        ...stored(organizationId),
        registryBytes: bytes,
        registryMeasuredAt: at,
      });
      return Promise.resolve();
    },
    addLogBytes: (organizationId, day, bytes) => {
      fail();
      const current = stored(organizationId);
      if (current.logDay !== null && current.logDay > day) return Promise.resolve();
      usage.set(organizationId, {
        ...current,
        logDay: day,
        logBytes: (current.logDay === day ? current.logBytes : 0) + bytes,
      });
      return Promise.resolve();
    },
    logVolumeReached: (organizationId, day, at) => {
      fail();
      const current = stored(organizationId);
      const dayStart = new Date(`${day}T00:00:00.000Z`);
      if (current.logVolumeReachedAt && current.logVolumeReachedAt >= dayStart)
        return Promise.resolve(false);
      usage.set(organizationId, {
        ...current,
        logDay: current.logDay ?? day,
        logVolumeReachedAt: at,
      });
      return Promise.resolve(true);
    },
  };

  const windowRows = new Map<string, { hits: number; endsAt: Date }>();
  const windows: QuotaWindows = {
    claim: (key, limit, endsAt, now) => {
      fail();
      const row = windowRows.get(key);
      if (!row || row.endsAt <= now) {
        windowRows.set(key, { hits: 1, endsAt });
        return Promise.resolve({ allowed: true, hits: 1, windowEndsAt: endsAt });
      }
      if (row.hits >= limit)
        return Promise.resolve({ allowed: false, hits: row.hits, windowEndsAt: row.endsAt });
      row.hits++;
      return Promise.resolve({ allowed: true, hits: row.hits, windowEndsAt: row.endsAt });
    },
  };

  const owned = new Map<string, string[]>();
  const accountOverrides = new Map<string, number>();
  const accounts: AccountLimitStore = {
    ownedOrganizations: (userId, except) =>
      Promise.resolve((owned.get(userId) ?? []).filter((id) => id !== except).length),
    override: (userId) => Promise.resolve(accountOverrides.get(userId) ?? null),
    setOverride: (userId, value) => {
      const previous = accountOverrides.get(userId) ?? null;
      if (value === null) accountOverrides.delete(userId);
      else accountOverrides.set(userId, value);
      return Promise.resolve(previous);
    },
  };

  const transaction: QuotaTransaction = {
    run: (work) => {
      scopes.push('none');
      return work();
    },
    runTenant: (organizationId, work) => {
      scopes.push(`tenant:${organizationId}`);
      return work();
    },
    runAccountDiscovery: (userId, work) => {
      scopes.push(`account:${userId}`);
      return work();
    },
  };

  const events = new DomainEventBus();
  const published: DomainEvent[] = [];
  let auditDown = false;
  events.subscribe((event) => {
    if (auditDown) return Promise.reject(new Error('audit down'));
    published.push(event);
    return Promise.resolve();
  });

  return {
    settings,
    store,
    windows,
    accounts,
    transaction,
    events,
    published,
    overrides,
    servers,
    deployments,
    usage,
    owned,
    accountOverrides,
    locks,
    scopes,
    reads,
    organizations,
    setStoreDown: (down: boolean) => {
      storeDown = down;
    },
    setAuditDown: (down: boolean) => {
      auditDown = down;
    },
  };
}
