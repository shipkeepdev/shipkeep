import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError, OPERATOR_ACTOR } from '@shipkeep/domain';

import { normalizeEmail } from '../../identity/domain/identity-policy';
import { OrganizationQuotas } from '../../quotas/application/organization-quotas';
import { OwnershipLimits } from '../../quotas/application/ownership-limits';
import type { Limit, OrganizationQuota } from '../../quotas/domain/quota';

import { OPERATOR_STORE, type OperatorStore } from './ports';

/** A limit the operator set: the one in force now, its own value, and the one it replaced. */
export interface OperatorLimitChange {
  readonly limit: Limit;
  /** Its own value; null gives it the installation's default. */
  readonly override: number | null;
  readonly previous: number | null;
}

/**
 * The operator's limits (ADR 0037, sections 5 to 7): an account's own limit on the organizations it
 * owns, and an organization's own limit of a quota, each in place of the installation's. Run from
 * the control plane's command line, which no route reaches, over the quotas' services. Each change
 * is one transaction with its audit, by the actor `operator`: a failed audit changes nothing.
 */
@Injectable()
export class OperatorLimits {
  constructor(
    @Inject(OPERATOR_STORE) private readonly store: OperatorStore,
    private readonly ownership: OwnershipLimits,
    private readonly quotas: OrganizationQuotas,
  ) {}

  /**
   * Sets how many organizations the account may own, or gives it the installation's limit again
   * (`default`). Those it owns beyond a lowered limit stay its own.
   */
  limitAccount(
    emailInput: string,
    value: number | 'default',
    now = new Date(),
  ): Promise<OperatorLimitChange & { email: string }> {
    const email = normalizeEmail(emailInput);
    return this.store.transaction(async () => {
      const account = await this.store.lockAccount(email);
      if (!account) throw new NotFoundError('Account');
      const change = await this.ownership.setOverride(account.id, value, OPERATOR_ACTOR, now);
      return { email: account.email, ...change };
    });
  }

  /**
   * Sets the organization's own limit of one quota, or gives it the installation's again
   * (`default`). A limit lowered below the usage removes nothing: new work waits.
   */
  setQuota(
    organizationId: string,
    quota: OrganizationQuota,
    value: number | 'default',
    now = new Date(),
  ): Promise<OperatorLimitChange & { slug: string }> {
    return this.store.transaction(() =>
      this.store.inOrganization(organizationId, async () => {
        const organization = await this.store.lockOrganization(organizationId);
        if (!organization) throw new NotFoundError('Organization');
        const change = await this.quotas.setOverride(
          organizationId,
          quota,
          value,
          OPERATOR_ACTOR,
          now,
        );
        return { slug: organization.slug, ...change };
      }),
    );
  }
}
