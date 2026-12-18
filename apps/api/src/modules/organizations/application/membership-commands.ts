import { Inject, Injectable } from '@nestjs/common';
import {
  canChangeMembership,
  canTransferOwnership,
  ConflictError,
  createEvent,
  isTenantId,
  NotFoundError,
  parseOrganizationRole,
  type OrganizationRole,
  type Secret,
} from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  AccountMutationAuthority,
  type AccountSubject,
  type PrivilegeChange,
  type PrivilegeChangeResult,
} from '../../identity/application/account-mutation-authority';
import type { SecurityContext } from '../../identity/application/mfa-commands';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import { type OwnershipCheck, OwnershipLimits } from '../../quotas/application/ownership-limits';

import { MEMBERSHIP_STORE, type MembershipRecord, type MembershipStore } from './membership-store';
import { TenantAccess } from './tenant-access';

@Injectable()
export class MembershipCommands {
  constructor(
    @Inject(MEMBERSHIP_STORE) private readonly store: MembershipStore,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
    private readonly limits: OwnershipLimits,
  ) {}

  async add(
    context: SecurityContext,
    organizationId: string,
    email: string,
    inputRole: unknown,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<PrivilegeChangeResult<MembershipRecord>> {
    const role = parseOrganizationRole(inputRole);
    // Read-only preliminary checks: never acquire an actor lock before the ordered pair.
    await this.access.require(context.userId, 'member.manage', { organizationId });
    const candidate = await this.accounts.findVerifiedAccount(email);
    if (!candidate) {
      // Same answer as for an existing account with a wrong password: no existence oracle.
      await this.accounts.confirmPassword(context, password);
      throw new NotFoundError('resource');
    }
    return this.accounts.changePrivileges(
      context,
      candidate.userId,
      password,
      factor,
      async (subject) => {
        const ownership = await this.ownership(subject.userId, organizationId, role);
        return this.locked(context, organizationId, async () => {
          if (!subject.active || subject.email !== candidate.email)
            throw new NotFoundError('resource');
          const current = await this.store.forUser(organizationId, subject.userId);
          if (current && current.orgRole !== role)
            throw new ConflictError(
              'membership_exists',
              'Change the existing membership role instead.',
            );
          await this.authorize(context, organizationId, current?.orgRole ?? 'member', role);
          if (current) return { value: current, changed: false };
          ownership.assert();
          const member = {
            id: uuidv7(),
            organizationId,
            userId: subject.userId,
            orgRole: role,
            createdAt: now,
            updatedAt: now,
          };
          await this.store.insert(member);
          await this.audit('added', context, member, now);
          return { value: member, changed: true };
        });
      },
      now,
    );
  }

  async setRole(
    context: SecurityContext,
    organizationId: string,
    membershipId: string,
    inputRole: unknown,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<PrivilegeChangeResult<MembershipRecord>> {
    const role = parseOrganizationRole(inputRole);
    return this.change(
      context,
      organizationId,
      membershipId,
      password,
      factor,
      async (current, subject, ownership) => {
        if (!current || !subject.active) throw new NotFoundError('resource');
        await this.authorize(context, organizationId, current.orgRole, role, current.id);
        if (current.orgRole === role) return { value: current, changed: false };
        ownership.assert();
        const member = await this.store.setRole(organizationId, membershipId, role, now);
        await this.audit('role_changed', context, member, now, current.orgRole);
        return { value: member, changed: true };
      },
      now,
      role,
    );
  }

  /**
   * Hands ownership to another admin: they become an owner and the caller an admin, in one
   * transaction under one reauthentication. Both role changes are audited; the target's
   * credentials are invalidated and the caller's rotated, as for any privilege change.
   */
  transferOwnership(
    context: SecurityContext,
    organizationId: string,
    membershipId: string,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<PrivilegeChangeResult<MembershipRecord>> {
    return this.change(
      context,
      organizationId,
      membershipId,
      password,
      factor,
      async (target, subject, ownership) => {
        if (!target || !subject.active) throw new NotFoundError('resource');
        const actor = await this.store.forUser(organizationId, context.userId);
        if (!actor) throw new NotFoundError('resource');
        if (!canTransferOwnership(actor.orgRole, target.orgRole, target.userId === actor.userId)) {
          if (actor.orgRole !== 'owner') throw new NotFoundError('resource');
          throw new ConflictError(
            'ownership_target_not_admin',
            'Ownership goes to another admin. Make this member an admin first.',
          );
        }
        // The account receiving ownership stays within the organizations it may own (ADR 0037).
        ownership.assert();
        const promoted = await this.store.setRole(organizationId, target.id, 'owner', now);
        await this.audit('role_changed', context, promoted, now, target.orgRole);
        const demoted = await this.store.setRole(organizationId, actor.id, 'admin', now);
        await this.audit('role_changed', context, demoted, now, actor.orgRole);
        return { value: promoted, changed: true, actorChanged: true };
      },
      now,
      'owner',
    );
  }

  remove(
    context: SecurityContext,
    organizationId: string,
    membershipId: string,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<PrivilegeChangeResult<null>> {
    return this.change(
      context,
      organizationId,
      membershipId,
      password,
      factor,
      async (current) => {
        if (!current) return { value: null, changed: false };
        await this.authorize(context, organizationId, current.orgRole, undefined, current.id);
        await this.store.remove(organizationId, membershipId);
        await this.audit('removed', context, current, now);
        return { value: null, changed: true };
      },
      now,
    );
  }

  private async change<T>(
    context: SecurityContext,
    organizationId: string,
    membershipId: string,
    password: Secret,
    factor: MfaProofInput,
    operation: (
      current: MembershipRecord | null,
      subject: AccountSubject,
      ownership: OwnershipCheck,
    ) => Promise<PrivilegeChange<T>>,
    now: Date,
    /** The role the member may gain: an owner's is checked against the account's limit. */
    gains?: OrganizationRole,
  ): Promise<PrivilegeChangeResult<T>> {
    if (!isTenantId(membershipId)) throw new NotFoundError('resource');
    await this.access.require(context.userId, 'member.manage', { organizationId });
    const initial = await this.store.transaction(organizationId, () =>
      this.store.find(organizationId, membershipId),
    );
    if (!initial) throw new NotFoundError('resource');
    return this.accounts.changePrivileges(
      context,
      initial.userId,
      password,
      factor,
      async (subject) => {
        const ownership = await this.ownership(subject.userId, organizationId, gains);
        return this.locked(context, organizationId, async () => {
          const current = await this.store.find(organizationId, membershipId);
          if (current && current.userId !== subject.userId) throw new NotFoundError('resource');
          return operation(current, subject, ownership);
        });
      },
      now,
    );
  }

  /**
   * Whether the account can own one more organization, read before the organization's scope while
   * both accounts' locks are held (ADR 0037, section 7). Asserted once the change is authorized
   * and known to make it an owner, so a refusal never answers a change refused anyway.
   */
  private ownership(
    userId: string,
    organizationId: string,
    role: OrganizationRole | undefined,
  ): Promise<OwnershipCheck> {
    return role === 'owner'
      ? this.limits.check(userId, organizationId)
      : Promise.resolve({ assert: () => undefined });
  }
  private locked<T>(
    context: SecurityContext,
    organizationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.store.transaction(organizationId, async () => {
      await this.store.lockOrganization(organizationId);
      await this.access.require(context.userId, 'member.manage', { organizationId });
      return operation();
    });
  }
  private async authorize(
    context: SecurityContext,
    organizationId: string,
    current: OrganizationRole,
    next: OrganizationRole | undefined,
    membershipId?: string,
  ): Promise<void> {
    const actor = await this.store.forUser(organizationId, context.userId);
    const owners = await this.store.ownerCount(organizationId);
    if (canChangeMembership(actor?.orgRole ?? '', current, next, owners)) {
      // An owner whose account is being deleted holds nothing once purged: the last other owner
      // stays (ADR 0037, section 8).
      if (
        current === 'owner' &&
        next !== 'owner' &&
        membershipId !== undefined &&
        (await this.store.liveOwnersExcept(organizationId, membershipId)) === 0
      )
        throw lastOwner();
      return;
    }
    if (actor?.orgRole === 'owner' && current === 'owner' && next !== 'owner' && owners === 1)
      throw lastOwner();
    throw new NotFoundError('resource');
  }
  private audit(
    action: string,
    context: SecurityContext,
    member: MembershipRecord,
    now: Date,
    previousRole?: OrganizationRole,
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type: `membership.${action}`,
        organizationId: member.organizationId,
        occurredAt: now,
        actor: { kind: 'user', id: context.userId, ip: context.ip },
        target: { type: 'membership', id: member.id },
        payload: {
          userId: member.userId,
          role: member.orgRole,
          ...(previousRole ? { previousRole } : {}),
          ...(action === 'removed' ? { resourceBindingsRevoked: true } : {}),
        },
      }),
    ]);
  }
}

function lastOwner(): ConflictError {
  return new ConflictError(
    'last_organization_owner',
    'Add another owner before removing this ownership.',
  );
}
