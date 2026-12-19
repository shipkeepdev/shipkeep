import { Inject, Injectable } from '@nestjs/common';
import type { Permission } from '@shipkeep/domain';

import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TokenPermissionError } from '../../identity/domain/token-permission-error';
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

  /**
   * Whether they also have a stronger permission, for a command that finds it needs one. With an
   * API token, the token must hold it too.
   */
  async allows(
    context: SecurityContext,
    permission: Exclude<Permission, 'profile.read'>,
    { organizationId, projectId, environmentId }: Omit<BackedUpDatabase, 'databaseId'>,
  ): Promise<boolean> {
    const scope = { organizationId, projectId, environmentId };
    const credential = context.apiCredential ? 'api_token' : 'session';
    if (!(await this.access.allows(context.userId, permission, scope, credential))) return false;
    if (!context.apiCredential) return true;
    try {
      await this.accounts.run(context, () => Promise.resolve(), { permission, target: scope });
      return true;
    } catch (error: unknown) {
      if (error instanceof TokenPermissionError) return false;
      throw error;
    }
  }
}
