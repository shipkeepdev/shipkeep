import { Inject, Injectable } from '@nestjs/common';
import { type LegalDocumentVersion, legalVersionChanged } from '@shipkeep/domain';

import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';

import { ORGANIZATION_STORE, type OrganizationStore } from './organization-store';
import { TenantAccess } from './tenant-access';

export interface OrganizationDpa {
  /** The current DPA; undefined when the installation asks for none. */
  readonly dpa?: LegalDocumentVersion;
  readonly accepted: boolean;
  /** Whether this account may accept it for the organization: its owners. */
  readonly canAccept: boolean;
}

/**
 * An organization's data processing agreement (ADR 0037, section 9). The DPA binds the
 * organization, so an owner accepts it, for all its members: at its creation, and after a new
 * version. Until then it refuses new work (`409 dpa_acceptance_required`).
 */
@Injectable()
export class OrganizationDpaCommands {
  constructor(
    @Inject(ORGANIZATION_STORE) private readonly store: OrganizationStore,
    private readonly authority: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly legal: LegalAcceptances,
  ) {}

  /** For any member: the caller's access to the organization is checked before this runs. */
  async status(context: SecurityContext, organizationId: string): Promise<OrganizationDpa> {
    const dpa = this.legal.documents().dpa;
    const accepted = await this.legal.organizationAccepted(organizationId);
    const canAccept = await this.access.allows(context.userId, 'billing.manage', {
      organizationId,
    });
    return { ...(dpa ? { dpa } : {}), accepted, canAccept };
  }

  /**
   * An owner accepts the current version for the organization, once: audited as
   * `organization.dpa_accepted`. Another owner, or the same one again, records nothing.
   */
  async accept(
    context: SecurityContext,
    organizationId: string,
    version: string,
    now = new Date(),
  ): Promise<void> {
    // Before anything is read: only the current version, and only when a DPA is set.
    const dpa = this.legal.dpa(version);
    if (!dpa) throw legalVersionChanged('dpa', undefined);
    const target = { organizationId };
    await this.authority.run(
      context,
      () =>
        this.store.transaction(organizationId, async () => {
          // Rechecked under the account's lock: an owner demoted meanwhile accepts nothing.
          await this.access.require(context.userId, 'billing.manage', target);
          await this.legal.recordDpa(
            organizationId,
            context.userId,
            dpa,
            resourceActor(context),
            now,
          );
        }),
      { permission: 'billing.manage', target },
    );
  }
}
