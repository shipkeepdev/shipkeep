import { Inject, Injectable } from '@nestjs/common';
import {
  isOrganizationSuspended,
  organizationSuspendedError,
  type OrganizationSuspension,
  organizationSuspensionReason,
} from '@shipkeep/domain';

export const ORGANIZATION_SUSPENSION_STORE = Symbol('OrganizationSuspensionStore');
export interface OrganizationSuspensionStore {
  /**
   * The organization's suspension, read in its own tenant context, which joins the caller's
   * transaction. Undefined when it does not exist. A suspension with an account holds only while
   * that account is suspended. With `lock`, the organization's row is shared-locked until the
   * transaction ends: a suspension, which locks it for update, then waits for it, or comes first.
   */
  find(organizationId: string, lock?: boolean): Promise<OrganizationSuspension | undefined>;
}

/**
 * Whether an organization is suspended (ADR 0037, section 7): it keeps what runs, and does nothing
 * new. Read where new work starts: a mutating request, an agent action, a webhook, a log batch.
 */
@Injectable()
export class OrganizationSuspensions {
  constructor(
    @Inject(ORGANIZATION_SUSPENSION_STORE) private readonly store: OrganizationSuspensionStore,
  ) {}

  async isSuspended(organizationId: string): Promise<boolean> {
    const suspension = await this.store.find(organizationId);
    return suspension !== undefined && isOrganizationSuspended(suspension);
  }

  /**
   * Refuses with `organization_suspended` and its reason while the organization is suspended.
   * With `lock`, the answer holds until the caller's transaction ends.
   */
  async assertNotSuspended(organizationId: string, lock = false): Promise<void> {
    const suspension = await this.store.find(organizationId, lock);
    const reason = suspension && organizationSuspensionReason(suspension);
    if (reason) throw organizationSuspendedError(reason);
  }
}
