import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { NotFoundError } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type {
  AccountLimitStore,
  QuotaStore,
  QuotaWindows,
  StoredUsage,
} from '../application/ports';
import type { OrganizationQuota, QuotaOverrides } from '../domain/quota';

/**
 * The advisory lock that serializes the checks of one quota of one organization, taken as
 * `pg_advisory_xact_lock(QUOTA_LOCK, hashtext(organizationId || quota))`.
 */
const QUOTA_LOCK = 7_315_340;

/** Each quota's column of `organization_quotas`: a fixed list, never a caller's text. */
const COLUMNS = {
  servers: 'servers',
  registry: 'registryBytes',
  logs: 'logBytesPerDay',
  deployments: 'deploymentsPerHour',
  api_requests: 'apiRequestsPerMinute',
} as const satisfies Record<OrganizationQuota, string>;

type OverrideRow = Partial<Record<(typeof COLUMNS)[OrganizationQuota], number | bigint | null>>;

/** Quota overrides, counts and measures of an organization (ADR 0037), under its tenant scope. */
@Injectable()
export class PrismaQuotaStore implements QuotaStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async exists(organizationId: string): Promise<boolean> {
    return (await this.database.client.organization.count({ where: { id: organizationId } })) > 0;
  }

  async overrides(organizationId: string): Promise<QuotaOverrides> {
    const row = await this.database.client.organizationQuota.findUnique({
      where: { organizationId },
    });
    return row ? overridesOf(row) : {};
  }

  async setOverride(
    organizationId: string,
    quota: OrganizationQuota,
    value: number | null,
    now: Date,
  ): Promise<number | null> {
    const column = COLUMNS[quota];
    const stored = quota === 'registry' || quota === 'logs' ? toBigInt(value) : value;
    // The row is locked first, so two changes of one organization cannot both read one previous.
    await this.database.client.$executeRaw`
      INSERT INTO organization_quotas (organization_id, updated_at) VALUES (${organizationId}::uuid, ${now})
      ON CONFLICT (organization_id) DO NOTHING`;
    const rows = await this.database.client.$queryRaw<OverrideRow[]>`
      SELECT servers, registry_bytes AS "registryBytes", log_bytes_per_day AS "logBytesPerDay",
        deployments_per_hour AS "deploymentsPerHour",
        api_requests_per_minute AS "apiRequestsPerMinute"
      FROM organization_quotas WHERE organization_id = ${organizationId}::uuid FOR UPDATE`;
    const previous = rows.at(0)?.[column];
    await this.database.client.organizationQuota.update({
      where: { organizationId },
      data: { [column]: stored, updatedAt: now },
    });
    return previous === null || previous === undefined ? null : Number(previous);
  }

  async lock(organizationId: string, quota: OrganizationQuota): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${QUOTA_LOCK}::int, hashtext(${`${organizationId}:${quota}`}))`;
  }

  serversInUse(organizationId: string): Promise<number> {
    return this.database.client.node.count({
      where: { organizationId, status: { not: 'removed' } },
    });
  }

  deploymentsSince(organizationId: string, since: Date): Promise<number> {
    // A rollback is how a team repairs; a stop or a maintenance change releases nothing new.
    return this.database.client.deployment.count({
      where: {
        organizationId,
        startedAt: { gt: since },
        trigger: { not: 'rollback' },
        planStop: false,
        planMaintenance: null,
      },
    });
  }

  async usage(organizationId: string): Promise<StoredUsage | undefined> {
    const row = await this.database.client.organizationUsage.findUnique({
      where: { organizationId },
    });
    if (!row) return undefined;
    return {
      registryBytes: Number(row.registryBytes),
      registryMeasuredAt: row.registryMeasuredAt,
      logDay: row.logDay ? row.logDay.toISOString().slice(0, 10) : null,
      logBytes: Number(row.logBytes),
      logVolumeReachedAt: row.logVolumeReachedAt,
    };
  }

  async setRegistryBytes(organizationId: string, bytes: number, at: Date): Promise<void> {
    // A measure older than the one stored never replaces it.
    await this.database.client.$executeRaw`
      INSERT INTO organization_usage (organization_id, registry_bytes, registry_measured_at, updated_at)
      VALUES (${organizationId}::uuid, ${BigInt(bytes)}, ${at}, ${at})
      ON CONFLICT (organization_id) DO UPDATE SET
        registry_bytes = EXCLUDED.registry_bytes,
        registry_measured_at = EXCLUDED.registry_measured_at,
        updated_at = EXCLUDED.updated_at
      WHERE organization_usage.registry_measured_at IS NULL
        OR organization_usage.registry_measured_at <= EXCLUDED.registry_measured_at`;
  }

  async addLogBytes(organizationId: string, day: string, bytes: number, now: Date): Promise<void> {
    await this.database.client.$executeRaw`
      INSERT INTO organization_usage (organization_id, log_day, log_bytes, updated_at)
      VALUES (${organizationId}::uuid, ${day}::date, ${BigInt(bytes)}, ${now})
      ON CONFLICT (organization_id) DO UPDATE SET
        log_bytes = CASE WHEN organization_usage.log_day = EXCLUDED.log_day
          THEN organization_usage.log_bytes + EXCLUDED.log_bytes ELSE EXCLUDED.log_bytes END,
        log_day = EXCLUDED.log_day,
        updated_at = EXCLUDED.updated_at
      WHERE organization_usage.log_day IS NULL OR organization_usage.log_day <= EXCLUDED.log_day`;
  }

  async logVolumeReached(organizationId: string, day: string, at: Date): Promise<boolean> {
    const rows = await this.database.client.$queryRaw<{ reached: Date }[]>`
      INSERT INTO organization_usage (organization_id, log_day, log_volume_reached_at, updated_at)
      VALUES (${organizationId}::uuid, ${day}::date, ${at}, ${at})
      ON CONFLICT (organization_id) DO UPDATE SET
        log_volume_reached_at = EXCLUDED.log_volume_reached_at,
        updated_at = EXCLUDED.updated_at
      WHERE organization_usage.log_volume_reached_at IS NULL
        OR organization_usage.log_volume_reached_at < ${day}::date::timestamp AT TIME ZONE 'UTC'
      RETURNING log_volume_reached_at AS reached`;
    return rows.length === 1;
  }
}

function overridesOf(row: OverrideRow): QuotaOverrides {
  const overrides: Partial<Record<OrganizationQuota, number>> = {};
  for (const [quota, column] of Object.entries(COLUMNS) as [
    OrganizationQuota,
    (typeof COLUMNS)[OrganizationQuota],
  ][]) {
    const value = row[column];
    if (value !== null && value !== undefined) overrides[quota] = Number(value);
  }
  return overrides;
}

function toBigInt(value: number | null): bigint | null {
  return value === null ? null : BigInt(value);
}

/**
 * Fixed windows under a SHA-256 of their key (ADR 0037), like the identity limits: no key is
 * stored as given, so a client network's address is not kept.
 */
@Injectable()
export class PrismaQuotaWindows implements QuotaWindows {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async claim(
    key: string,
    limit: number,
    endsAt: Date,
    now: Date,
  ): Promise<{ allowed: boolean; hits: number; windowEndsAt: Date }> {
    const keyHash = createHash('sha256').update('shipkeep:quota-window:').update(key).digest('hex');
    return this.database.run(async () => {
      // A bounded cleanup keeps windows that ended from piling up.
      await this.database.client.$executeRaw`DELETE FROM quota_windows WHERE key_hash IN (
        SELECT key_hash FROM quota_windows WHERE window_ends_at <= ${now}
        ORDER BY window_ends_at LIMIT 100 FOR UPDATE SKIP LOCKED)`;
      const rows = await this.database.client.$queryRaw<{ hits: number; windowEndsAt: Date }[]>`
        INSERT INTO quota_windows (key_hash, hits, window_ends_at) VALUES (${keyHash}, 1, ${endsAt})
        ON CONFLICT (key_hash) DO UPDATE SET
          hits = CASE WHEN quota_windows.window_ends_at <= ${now} THEN 1 ELSE quota_windows.hits + 1 END,
          window_ends_at = CASE WHEN quota_windows.window_ends_at <= ${now}
            THEN EXCLUDED.window_ends_at ELSE quota_windows.window_ends_at END
        WHERE quota_windows.window_ends_at <= ${now} OR quota_windows.hits < ${limit}
        RETURNING hits, window_ends_at AS "windowEndsAt"`;
      const admitted = rows.at(0);
      if (admitted) return { allowed: true, ...admitted };
      const held = await this.database.client.quotaWindow.findUniqueOrThrow({
        where: { keyHash },
      });
      return { allowed: false, hits: held.hits, windowEndsAt: held.windowEndsAt };
    });
  }
}

/** The organizations an account owns, and its own limit on them (ADR 0037, section 7). */
@Injectable()
export class PrismaAccountLimitStore implements AccountLimitStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  ownedOrganizations(userId: string, except?: string): Promise<number> {
    // Row security shows the account its own memberships only (account discovery).
    return this.database.client.membership.count({
      where: {
        userId,
        orgRole: 'owner',
        ...(except !== undefined ? { organizationId: { not: except } } : {}),
      },
    });
  }

  async override(userId: string): Promise<number | null> {
    const row = await this.database.client.accountLimit.findUnique({ where: { userId } });
    return row?.ownedOrganizations ?? null;
  }

  async setOverride(userId: string, value: number | null, now: Date): Promise<number | null> {
    if ((await this.database.client.user.count({ where: { id: userId } })) === 0)
      throw new NotFoundError('account');
    // Locked first: two changes of one account cannot both read one previous limit.
    const rows = await this.database.client.$queryRaw<{ previous: number | null }[]>`
      SELECT owned_organizations AS previous FROM account_limits
      WHERE user_id = ${userId}::uuid FOR UPDATE`;
    await this.database.client.$executeRaw`
      INSERT INTO account_limits (user_id, owned_organizations, updated_at)
      VALUES (${userId}::uuid, ${value}::int, ${now})
      ON CONFLICT (user_id) DO UPDATE SET
        owned_organizations = EXCLUDED.owned_organizations, updated_at = EXCLUDED.updated_at`;
    return rows.at(0)?.previous ?? null;
  }
}
