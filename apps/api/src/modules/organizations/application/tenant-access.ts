import { Inject, Injectable } from '@nestjs/common';
import {
  allowsTenantAction,
  isTenantId,
  NotFoundError,
  PERMISSIONS,
  type ResourceContext,
} from '@shipkeep/domain';

import {
  type PlacedEnvironment,
  TENANT_ACCESS_STORE,
  type TenantAccessStore,
} from './tenant-access-store';

const permissions: ReadonlySet<string> = new Set(PERMISSIONS);
/**
 * What an organization being deleted still allows (ADR 0037, section 8): its owners, from a
 * browser session, read it and act on its deletion (cancel, export). Nothing else, and no API
 * token at all.
 */
const WHILE_DELETING: ReadonlySet<string> = new Set(['organization.read', 'organization.delete']);

/** How the requester authenticated: a browser session, or an API token. */
export type TenantCredential = 'session' | 'api_token';

/** Live authorization for sessions and API tokens; never accepts role/protection metadata. */
@Injectable()
export class TenantAccess {
  constructor(@Inject(TENANT_ACCESS_STORE) private readonly store: TenantAccessStore) {}

  async allows(
    userId: string,
    permission: string,
    target: ResourceContext,
    credential: TenantCredential = 'session',
  ): Promise<boolean> {
    const organizationId = target.organizationId;
    if (
      !isTenantId(userId) ||
      !isTenantId(organizationId) ||
      !permissions.has(permission) ||
      permission === 'profile.read' ||
      (target.projectId !== undefined && !isTenantId(target.projectId)) ||
      (target.environmentId !== undefined &&
        (!isTenantId(target.environmentId) || !target.projectId))
    )
      return false;
    return this.store.transaction(organizationId, async () => {
      const current = await this.store.resolve(userId, organizationId, target);
      if (current === undefined) return false;
      if (
        current.deleting &&
        (credential !== 'session' ||
          current.membership.role !== 'owner' ||
          !WHILE_DELETING.has(permission))
      )
        return false;
      return allowsTenantAction(current.membership, permission, current.resource);
    });
  }

  async require(userId: string, permission: string, target: ResourceContext): Promise<void> {
    // One response for missing resources and unavailable permissions; no cross-tenant existence leak.
    if (!(await this.allows(userId, permission, target))) throw new NotFoundError('resource');
  }

  /**
   * The environments of an organization a person may read, for what is listed across all of them:
   * the decision of each environment's own routes, and none while the organization is being deleted.
   */
  readableEnvironments(
    userId: string,
    organizationId: string,
  ): Promise<readonly PlacedEnvironment[]> {
    return this.store.transaction(organizationId, async () => {
      const current = await this.store.everywhere(userId, organizationId);
      if (!current || current.deleting) return [];
      return current.environments.filter((environment) =>
        allowsTenantAction(current.membership, 'environment.read', {
          organizationId,
          projectId: environment.project.id,
          environmentId: environment.id,
          protected: environment.protected,
        }),
      );
    });
  }
}
