import { Inject, Injectable } from '@nestjs/common';
import type { Permission } from '@shipkeep/domain';

import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';

import { type BackedUpDatabase, BACKUP_TRANSACTION, type BackupTransaction } from './ports';

/** Runs what a person asks of an environment's backups, once they are found to have the right. */
@Injectable()
export class BackupAccess {
  constructor(
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  run<T>(
    context: SecurityContext,
    permission: Exclude<Permission, 'profile.read'>,
    { organizationId, projectId, environmentId }: Omit<BackedUpDatabase, 'databaseId'>,
    work: () => Promise<T>,
  ): Promise<T> {
    const scope = { organizationId, projectId, environmentId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, scope);
        return this.transaction.runTenant(organizationId, work);
      },
      { permission, target: scope },
    );
  }
}
