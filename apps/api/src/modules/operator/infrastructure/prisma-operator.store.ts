import { Injectable } from '@nestjs/common';
import type { AccountStatus, SuspensionReason } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { organizationSuspension } from '../../organizations/infrastructure/prisma-organization-suspension.store';
import type { OperatorAccount, OperatorOrganization, OperatorStore } from '../application/ports';

const STATUSES: ReadonlySet<string> = new Set([
  'pending',
  'active',
  'suspended',
  'disabled',
  'deleting',
]);

/**
 * The operator's reads and changes (ADR 0037). Accounts are installation-wide rows; each
 * organization is read and changed in its own tenant scope, and the lists across organizations
 * are read in the operator's scope, SELECT only (`PrismaUnitOfWork.runOperator`).
 */
@Injectable()
export class PrismaOperatorStore implements OperatorStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.database.run(work);
  }

  async lockAccount(email: string): Promise<OperatorAccount | undefined> {
    const rows = await this.database.client.$queryRaw<
      { id: string; email: string; status: string; email_verified_at: Date | null }[]
    >`SELECT id, email::text AS email, status, email_verified_at
      FROM users WHERE email = ${email}::citext FOR UPDATE`;
    const row = rows.at(0);
    if (!row) return undefined;
    // The schema allows no other status: one it does not know is never changed.
    if (!STATUSES.has(row.status)) throw new Error('unknown account status');
    return {
      id: row.id,
      email: row.email,
      status: row.status as AccountStatus,
      verified: row.email_verified_at !== null,
    };
  }

  async setAccountStatus(
    accountId: string,
    change: { status: AccountStatus; reason: SuspensionReason | null; at: Date | null },
  ): Promise<void> {
    await this.database.client.user.update({
      where: { id: accountId },
      data: {
        status: change.status,
        suspensionReason: change.reason,
        suspendedAt: change.at,
        // The security version is left alone: sessions and tokens work again once it ends.
      },
      select: { id: true },
    });
  }

  organizationsOwnedAlone(accountId: string): Promise<string[]> {
    return this.database.runOperator(async () =>
      (
        await this.database.client.membership.findMany({
          where: {
            userId: accountId,
            orgRole: 'owner',
            organization: {
              memberships: { none: { orgRole: 'owner', userId: { not: accountId } } },
            },
          },
          select: { organizationId: true },
          orderBy: { organizationId: 'asc' },
        })
      ).map((row) => row.organizationId),
    );
  }

  organizationsSuspendedWith(accountId: string): Promise<string[]> {
    return this.database.runOperator(async () =>
      (
        await this.database.client.organization.findMany({
          where: { suspendedWithAccount: accountId },
          select: { id: true },
          orderBy: { id: 'asc' },
        })
      ).map((row) => row.id),
    );
  }

  inOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.database.runTenant(organizationId, work);
  }

  async lockOrganization(organizationId: string): Promise<OperatorOrganization | undefined> {
    const client = this.database.client;
    const locked = await client.$queryRaw<
      { id: string }[]
    >`SELECT id FROM organizations WHERE id = ${organizationId}::uuid FOR UPDATE`;
    if (!locked.length) return undefined;
    const row = await client.organization.findUnique({
      where: { id: organizationId },
      select: {
        id: true,
        slug: true,
        suspensionReason: true,
        suspendedWith: { select: { id: true, suspensionReason: true } },
        memberships: { where: { orgRole: 'owner' }, select: { userId: true } },
      },
    });
    if (!row) return undefined;
    return {
      id: row.id,
      slug: row.slug,
      suspension: organizationSuspension(row),
      owners: row.memberships.map((membership) => membership.userId),
    };
  }

  async setOwnSuspension(
    organizationId: string,
    reason: SuspensionReason | null,
    at: Date | null,
  ): Promise<void> {
    await this.database.client.organization.updateMany({
      where: { id: organizationId },
      data: { suspensionReason: reason, suspendedAt: at },
    });
  }

  async setSuspendedWith(organizationId: string, accountId: string | null): Promise<void> {
    await this.database.client.organization.updateMany({
      where: { id: organizationId },
      data: { suspendedWithAccount: accountId },
    });
  }

  async ownerEmails(organizationId: string): Promise<string[]> {
    const owners = await this.database.client.membership.findMany({
      where: { organizationId, orgRole: 'owner' },
      select: { user: { select: { email: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return owners.map((owner) => owner.user.email);
  }
}
