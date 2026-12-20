import { Inject, Injectable } from '@nestjs/common';

import { zoneOf } from '../../deployments/domain/private-network-set';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import type { PlacedEnvironment } from '../../organizations/application/tenant-access-store';

import { type DatabaseView, databaseView } from './database-commands';
import {
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  type DatabaseStore,
  type DatabaseTransaction,
} from './ports';

/** Databases of an organization listed at most, as its volumes are. */
const LISTED = 200;

export interface PlacedDatabase extends DatabaseView {
  readonly environment: PlacedEnvironment;
}

/**
 * Every database of an organization that a person may read, with where it is: for the Databases page
 * and the Overview, which would otherwise ask each environment. Being a member is enough to ask;
 * what is answered follows the role held in each environment.
 */
@Injectable()
export class OrganizationDatabases {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_TRANSACTION) private readonly transaction: DatabaseTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  list(
    context: SecurityContext,
    organizationId: string,
  ): Promise<{ items: PlacedDatabase[]; truncated: boolean }> {
    return this.accounts.run(context, async () => {
      await this.access.require(context.userId, 'organization.read', { organizationId });
      return this.transaction.runTenant(organizationId, async () => {
        const environments = new Map(
          (await this.access.readableEnvironments(context.userId, organizationId)).map((place) => [
            place.id,
            place,
          ]),
        );
        const found = await this.store.ofEnvironments([...environments.keys()], LISTED + 1);
        const listed = found.slice(0, LISTED);
        const backups = await this.store.backups(listed.map(({ database }) => database.id));
        const items = listed.flatMap((stored) => {
          const environment = environments.get(stored.database.environmentId);
          if (!environment) return [];
          const zone = zoneOf(environment.name, environment.project.slug);
          return [{ ...databaseView(stored, zone, backups.get(stored.database.id)), environment }];
        });
        return { items, truncated: found.length > LISTED };
      });
    });
  }
}
