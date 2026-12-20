import { Injectable } from '@nestjs/common';
import type { OrganizationSuspension } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { OrganizationSuspensionStore } from '../application/organization-suspensions';
import { organizationSuspension } from '../domain/organization-suspension';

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
