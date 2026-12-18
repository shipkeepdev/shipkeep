import { Injectable } from '@nestjs/common';
import { isSuspensionReason, type OrganizationSuspension } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { OrganizationSuspensionStore } from '../application/organization-suspensions';

interface Row {
  readonly suspension_reason: string | null;
  readonly account_id: string | null;
  readonly account_reason: string | null;
}

@Injectable()
export class PrismaOrganizationSuspensionStore implements OrganizationSuspensionStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async find(organizationId: string, lock = false): Promise<OrganizationSuspension | undefined> {
    const rows = await this.database.runTenant(organizationId, () => {
      const client = this.database.client;
      return lock
        ? client.$queryRaw<Row[]>`
            SELECT o.suspension_reason, u.id AS account_id, u.suspension_reason AS account_reason
            FROM organizations o LEFT JOIN users u ON u.id = o.suspended_with_account
            WHERE o.id = ${organizationId}::uuid FOR SHARE OF o`
        : client.$queryRaw<Row[]>`
            SELECT o.suspension_reason, u.id AS account_id, u.suspension_reason AS account_reason
            FROM organizations o LEFT JOIN users u ON u.id = o.suspended_with_account
            WHERE o.id = ${organizationId}::uuid`;
    });
    const row = rows.at(0);
    return row
      ? organizationSuspension({
          suspensionReason: row.suspension_reason,
          suspendedWith: row.account_id
            ? { id: row.account_id, suspensionReason: row.account_reason }
            : null,
        })
      : undefined;
  }
}

/** The suspension a row holds. A reason the schema would refuse never reads as no suspension. */
export function organizationSuspension(row: {
  readonly suspensionReason: string | null;
  readonly suspendedWith: { readonly id: string; readonly suspensionReason: string | null } | null;
}): OrganizationSuspension {
  const own = row.suspensionReason;
  const account = row.suspendedWith;
  return {
    reason: own === null ? null : isSuspensionReason(own) ? own : 'security',
    // Suspended with the account while that account is suspended, and no longer.
    withAccount:
      account && isSuspensionReason(account.suspensionReason)
        ? { id: account.id, reason: account.suspensionReason }
        : null,
  };
}
