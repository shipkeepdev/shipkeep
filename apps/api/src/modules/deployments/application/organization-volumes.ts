import { Inject, Injectable } from '@nestjs/common';

import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { lateFirst, type OwnedVolume } from '../domain/volumes';

import {
  DEPLOYMENT_TRANSACTION,
  type DeploymentTransaction,
  VOLUME_STORE,
  type VolumeStore,
} from './ports';

/** As the databases of an organization (OrganizationDatabases). */
const LISTED = 200;

/**
 * The volumes that applications mount, in every environment that a person may read, with how their
 * backups stand: for the Overview, beside the databases (ADR 0038, section 6). Being a member is
 * enough to ask; what is answered follows the role held in each environment.
 */
@Injectable()
export class OrganizationVolumes {
  constructor(
    @Inject(VOLUME_STORE) private readonly store: VolumeStore,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  mounted(
    context: SecurityContext,
    organizationId: string,
    now = new Date(),
  ): Promise<{ items: OwnedVolume[]; truncated: boolean }> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'organization.read', { organizationId });
      return this.transaction.runTenant(organizationId, async () => {
        const environments = await this.access.readableEnvironments(context.userId, organizationId);
        const found = await this.store.backupsIn(environments.map(({ id }) => id));
        const listed = lateFirst(found, now).slice(0, LISTED);
        return {
          items: await this.store.owned(listed.map(({ id }) => id)),
          truncated: found.length > LISTED,
        };
      });
    });
  }
}
