import { Inject, Injectable } from '@nestjs/common';
import {
  createEvent,
  organizationSettings,
  type OrganizationSettingsInput,
  type Secret,
} from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import type { SessionGrant } from '../../identity/application/session-commands';
import { OwnershipLimits } from '../../quotas/application/ownership-limits';

import {
  ORGANIZATION_STORE,
  type OrganizationRecord,
  type OrganizationStore,
} from './organization-store';
import { TenantAccess } from './tenant-access';

@Injectable()
export class OrganizationCommands {
  constructor(
    @Inject(ORGANIZATION_STORE) private readonly store: OrganizationStore,
    private readonly authority: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
    private readonly legal: LegalAcceptances,
    private readonly limits: OwnershipLimits,
  ) {}

  /**
   * Creates an organization owned by the caller. Refused past the organizations the account may
   * own (`409 quota_exceeded`) and past the new organizations of its client network today (`429
   * rate_limited`), ADR 0037, section 7: both under the account's lock, so two creations of one
   * account cannot both pass, and a creation that fails counts nothing.
   *
   * `accepted.dpaVersion`: the version of the data processing agreement the creator, its first
   * owner, accepted for it. Required, and only the current one, when the installation sets a DPA
   * (ADR 0037, section 9); ignored when it does not.
   */
  async create(
    context: SecurityContext,
    input: OrganizationSettingsInput,
    password: Secret,
    factor: MfaProofInput,
    accepted: { readonly dpaVersion?: string } = {},
    now = new Date(),
  ): Promise<{ organization: OrganizationRecord; session: SessionGrant }> {
    const organization = {
      ...organizationSettings(input),
      id: uuidv7(),
      createdAt: now,
      updatedAt: now,
    };
    // Before the password is checked or anything written.
    const dpa = this.legal.dpa(accepted.dpaVersion);
    return this.authority.reauthenticated(
      context,
      password,
      factor,
      async () => {
        (await this.limits.check(context.userId)).assert();
        await this.limits.countCreation(context.userId, context.ip, now);
        return this.store.transaction(organization.id, async () => {
          await this.store.create(organization, context.userId);
          await this.audit('organization.created', context, organization, now);
          if (dpa)
            await this.legal.recordDpa(
              organization.id,
              context.userId,
              dpa,
              resourceActor(context),
              now,
            );
          const session = await this.authority.rotate(context, now);
          return { organization, session };
        });
      },
      now,
    );
  }

  async update(
    context: SecurityContext,
    organizationId: string,
    input: OrganizationSettingsInput,
    now = new Date(),
  ): Promise<OrganizationRecord> {
    const settings = organizationSettings(input);
    return this.authority.run(
      context,
      () =>
        this.store.transaction(organizationId, async () => {
          await this.access.require(context.userId, 'organization.update', { organizationId });
          const organization = await this.store.update(organizationId, settings, now);
          await this.audit('organization.updated', context, organization, now);
          return organization;
        }),
      { permission: 'organization.update', target: { organizationId } },
    );
  }

  private async audit(
    type: string,
    context: SecurityContext,
    organization: OrganizationRecord,
    now: Date,
  ): Promise<void> {
    await this.events.publish([
      createEvent({
        type,
        occurredAt: now,
        organizationId: organization.id,
        actor: resourceActor(context),
        target: { type: 'organization', id: organization.id },
        payload: {
          name: organization.name,
          slug: organization.slug,
          ...(type === 'organization.created' ? { ownerId: context.userId } : {}),
        },
      }),
    ]);
  }
}
