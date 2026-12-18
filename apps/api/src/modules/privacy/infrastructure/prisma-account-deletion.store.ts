import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type {
  AccountDeletionStore,
  AccountExportStore,
  AccountProfile,
  ExportedAcceptance,
  ExportedApiToken,
  ExportedEvent,
  ExportedMembership,
  ExportedSession,
  OwnedOrganization,
} from '../application/ports';

import { deletionRequestTime } from './deletion-request-time';

@Injectable()
export class PrismaAccountDeletionStore implements AccountDeletionStore, AccountExportStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.database.run(work);
  }

  async lockAccount(userId: string): Promise<string | null> {
    const rows = await this.database.client.$queryRaw<{ status: string }[]>`
      SELECT status FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    return rows.at(0)?.status ?? null;
  }

  account<T>(userId: string, work: () => Promise<T>): Promise<T> {
    return this.database.runAccountDiscovery(userId, work);
  }

  tenant<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.database.runTenant(organizationId, work);
  }

  async ownedOrganizations(userId: string): Promise<OwnedOrganization[]> {
    const rows = await this.database.client.membership.findMany({
      where: { userId, orgRole: 'owner' },
      select: { organization: { select: { id: true, name: true, slug: true } } },
      orderBy: { organizationId: 'asc' },
    });
    return rows.map((row) => row.organization);
  }

  async ownership(
    organizationId: string,
    userId: string,
  ): Promise<{ otherOwner: boolean; deleting: boolean }> {
    // The lock serializes owners of the organization who ask at the same time.
    const locked = await this.database.client.$queryRaw<{ purge_at: Date | null }[]>`
      SELECT purge_at FROM organizations WHERE id = ${organizationId}::uuid FOR UPDATE`;
    const others = await this.database.client.membership.count({
      where: {
        organizationId,
        orgRole: 'owner',
        userId: { not: userId },
        user: { status: { not: 'deleting' } },
      },
    });
    return { otherOwner: others > 0, deleting: (locked.at(0)?.purge_at ?? null) !== null };
  }

  requestTime(): Promise<Date> {
    return deletionRequestTime(this.database.client);
  }

  async markDeleting(userId: string, purgeAt: Date, requestedAt: Date): Promise<void> {
    const client = this.database.client;
    await client.user.update({
      where: { id: userId },
      data: {
        status: 'deleting',
        deletionRequestedAt: requestedAt,
        purgeAt,
        securityVersion: { increment: 1 },
        updatedAt: requestedAt,
      },
    });
    await client.userSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: requestedAt, updatedAt: requestedAt },
    });
    await client.identityToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: requestedAt, updatedAt: requestedAt },
    });
    await client.apiToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: requestedAt },
    });
  }

  async claimExport(userId: string, since: Date, now: Date): Promise<boolean> {
    const result = await this.database.client.user.updateMany({
      where: {
        id: userId,
        OR: [{ exportedAt: null }, { exportedAt: { lte: since } }],
      },
      data: { exportedAt: now, updatedAt: now },
    });
    return result.count === 1;
  }

  async lastExport(userId: string): Promise<Date | null> {
    const row = await this.database.client.user.findUnique({
      where: { id: userId },
      select: { exportedAt: true },
    });
    return row?.exportedAt ?? null;
  }

  async activeEmail(userId: string): Promise<string | null> {
    const row = await this.database.client.user.findFirst({
      where: { id: userId, status: 'active' },
      select: { email: true },
    });
    return row?.email ?? null;
  }

  async profile(userId: string): Promise<AccountProfile | null> {
    const row = await this.database.client.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        displayName: true,
        status: true,
        emailVerifiedAt: true,
        createdAt: true,
        mfa: {
          select: {
            enabledAt: true,
            recoveryCodes: { where: { usedAt: null }, select: { createdAt: true } },
          },
        },
      },
    });
    if (!row) return null;
    const enabledAt = row.mfa?.enabledAt ?? null;
    return {
      id: row.id,
      email: row.email,
      displayName: row.displayName,
      status: row.status,
      emailVerifiedAt: row.emailVerifiedAt,
      createdAt: row.createdAt,
      secondFactor: { enabled: enabledAt !== null, enabledAt },
      recoveryCodesLeft: enabledAt ? (row.mfa?.recoveryCodes.length ?? 0) : 0,
    };
  }

  sessions(userId: string, after: string | undefined, limit: number): Promise<ExportedSession[]> {
    return this.database.run(() =>
      this.database.client.userSession.findMany({
        where: { userId, ...(after ? { id: { gt: after } } : {}) },
        select: {
          id: true,
          ip: true,
          userAgent: true,
          createdAt: true,
          lastSeenAt: true,
          expiresAt: true,
          revokedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      }),
    );
  }

  apiTokens(userId: string, after: string | undefined, limit: number): Promise<ExportedApiToken[]> {
    return this.database.run(() =>
      this.database.client.apiToken.findMany({
        where: { userId, ...(after ? { id: { gt: after } } : {}) },
        // Never the token's hash.
        select: {
          id: true,
          name: true,
          scopes: true,
          organizationId: true,
          projectId: true,
          createdAt: true,
          expiresAt: true,
          revokedAt: true,
          lastUsedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      }),
    );
  }

  memberships(userId: string): Promise<ExportedMembership[]> {
    return this.database.runAccountDiscovery(userId, async () => {
      const rows = await this.database.client.membership.findMany({
        where: { userId },
        select: {
          orgRole: true,
          createdAt: true,
          organization: { select: { id: true, name: true, slug: true } },
        },
        orderBy: { organizationId: 'asc' },
      });
      return rows.map((row) => ({
        organizationId: row.organization.id,
        organizationName: row.organization.name,
        organizationSlug: row.organization.slug,
        role: row.orgRole,
        createdAt: row.createdAt,
      }));
    });
  }

  legalAcceptances(userId: string): Promise<ExportedAcceptance[]> {
    // The account's own: the terms. The DPAs it accepted belong to their organizations' exports.
    return this.database.runAccountDiscovery(userId, () =>
      this.database.client.legalAcceptance.findMany({
        where: { userId, organizationId: null },
        select: { document: true, version: true, acceptedAt: true },
        orderBy: [{ acceptedAt: 'asc' }, { id: 'asc' }],
      }),
    );
  }

  events(userId: string, after: string | undefined, limit: number): Promise<ExportedEvent[]> {
    // The account's own events: row security shows those it caused and those about it.
    return this.database.runAccountDiscovery(userId, () =>
      this.database.client.auditEvent.findMany({
        where: { organizationId: null, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' },
        take: limit,
      }),
    );
  }
}
