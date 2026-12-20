import { Inject, Injectable } from '@nestjs/common';
import {
  type Actor,
  ConflictError,
  createEvent,
  type DomainEvent,
  NotFoundError,
  type Secret,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { AuthenticationError } from '../../identity/domain/identity-policy';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { purgeTime } from '../domain/privacy';

import {
  type CancelledDeployment,
  ORGANIZATION_DELETION_STORE,
  type OrganizationDeletionState,
  type OrganizationDeletionStore,
} from './ports';

/**
 * Deleting an organization (ADR 0037, section 8, #255). An owner asks with a fresh password, the
 * second factor and a confirmation of `organization.delete` with the slug typed (CLAUDE.md rule
 * 7). It is refused while a server is enrolled. At once the organization is `deleting`: its
 * queued deployments are cancelled, and only its owners may still reach it, to read when it is
 * purged, export it, or cancel. Seven days later the purge removes it (`OrganizationPurge`).
 */
@Injectable()
export class OrganizationDeletion {
  constructor(
    @Inject(ORGANIZATION_DELETION_STORE) private readonly store: OrganizationDeletionStore,
    private readonly authority: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly confirmations: ConfirmationVerifier,
    private readonly events: DomainEventBus,
  ) {}

  async request(
    context: SecurityContext,
    organizationId: string,
    password: Secret,
    factor: MfaProofInput,
    confirmation: Secret,
    now = new Date(),
  ): Promise<{ purgeAt: Date }> {
    if (context.apiCredential) throw new AuthenticationError();
    return this.authority.reauthenticated(
      context,
      password,
      factor,
      () =>
        this.store.tenant(organizationId, async () => {
          await this.access.require(context.userId, 'organization.delete', { organizationId });
          const state = await this.store.lock(organizationId);
          if (!state) throw new NotFoundError('resource');
          if (state.purgeAt) throw alreadyDeleting(state.purgeAt);
          const confirmationId = await this.confirmations.consume(
            confirmation,
            { organizationId, action: 'organization.delete', target: organizationId },
            context.userId,
            now,
          );
          return this.schedule(
            organizationId,
            false,
            { kind: 'user', id: context.userId, ip: context.ip },
            now,
            { confirmationId },
          );
        }),
      now,
    );
  }

  /**
   * Cancels a deletion before its purge is due, with a fresh password and second factor. The purge
   * claims the organization under the same lock (`startPurge`): one of the two wins (#864).
   */
  async cancel(
    context: SecurityContext,
    organizationId: string,
    password: Secret,
    factor: MfaProofInput,
    clock: () => Date = () => new Date(),
  ): Promise<void> {
    if (context.apiCredential) throw new AuthenticationError();
    const now = clock();
    await this.authority.reauthenticated(
      context,
      password,
      factor,
      () =>
        this.store.tenant(organizationId, async () => {
          await this.access.require(context.userId, 'organization.delete', { organizationId });
          const state = await this.store.lock(organizationId);
          if (!state) throw new NotFoundError('resource');
          if (!state.purgeAt)
            throw new ConflictError(
              'organization_not_deleting',
              'This organization is not being deleted.',
            );
          // Read once the organization is locked: the password or the lock may have taken long.
          const at = clock();
          if (state.purgeStartedAt || state.purgeAt.getTime() <= at.getTime())
            throw new ConflictError(
              'organization_purge_started',
              'The purge of this organization has started: it can no longer be cancelled.',
            );
          await this.store.cancelDeletion(organizationId, at);
          await this.events.publish([
            createEvent({
              type: 'organization.deletion_cancelled',
              organizationId,
              actor: { kind: 'user', id: context.userId, ip: context.ip },
              target: { type: 'organization', id: organizationId },
              payload: { purgeAt: state.purgeAt.toISOString() },
              occurredAt: at,
            }),
          ]);
        }),
      now,
    );
  }

  /**
   * The purge's claim on one deletion, before anything outside PostgreSQL is deleted: false when that
   * deletion was cancelled, or asked again since, after the purge's run listed it. True again for a
   * purge that goes on after a stop.
   */
  async startPurge(
    organizationId: string,
    deletionRequestedAt: Date,
    clock: () => Date = () => new Date(),
  ): Promise<boolean> {
    return this.store.tenant(organizationId, async () => {
      const state = await this.store.lock(organizationId);
      const now = clock();
      if (
        !state?.purgeAt ||
        state.deletionRequestedAt?.getTime() !== deletionRequestedAt.getTime() ||
        state.purgeAt.getTime() > now.getTime()
      )
        return false;
      if (state.purgeStartedAt) return true;
      await this.store.markPurgeStarted(organizationId, now);
      await this.events.publish([
        createEvent({
          type: 'organization.purge_started',
          organizationId,
          actor: SYSTEM_ACTOR,
          target: { type: 'organization', id: organizationId },
          payload: { purgeAt: state.purgeAt.toISOString() },
          occurredAt: now,
        }),
      ]);
      return true;
    });
  }

  /** Where the organization's deletion stands, for its owners (`organization.delete`). */
  async state(
    context: SecurityContext,
    organizationId: string,
  ): Promise<OrganizationDeletionState> {
    return this.authority.run(context, () =>
      this.store.tenant(organizationId, async () => {
        await this.access.require(context.userId, 'organization.read', { organizationId });
        const state = await this.store.state(organizationId);
        if (!state) throw new NotFoundError('resource');
        return state;
      }),
    );
  }

  /**
   * Schedules the purge of an organization no server serves any more, for the operator's command
   * (#707): at `purgeAt`, `now` included for `--now`. The command removes the servers first, each
   * as the fleet removes one. Runs in its own tenant transaction; audited with `actor`.
   */
  async requestAsOperator(
    organizationId: string,
    actor: Actor,
    options: { readonly immediately: boolean },
    now = new Date(),
  ): Promise<{ purgeAt: Date }> {
    return this.store.tenant(organizationId, async () => {
      const state = await this.store.lock(organizationId);
      if (!state) throw new NotFoundError('organization');
      if (state.purgeAt) throw alreadyDeleting(state.purgeAt);
      return this.schedule(organizationId, options.immediately, actor, now, {});
    });
  }

  /**
   * Its purge after the grace period, or with `immediately` at once: both count from the request's
   * time, read last, under the backup gate's lock (ADR 0037, section 8).
   */
  private async schedule(
    organizationId: string,
    immediately: boolean,
    actor: Actor,
    now: Date,
    payload: Record<string, unknown>,
  ): Promise<{ purgeAt: Date }> {
    // Removing each server is a decision of its own, with its own confirmation (rule 10).
    const servers = await this.store.enrolledServers(organizationId);
    if (servers > 0)
      throw new ConflictError(
        'organization_has_servers',
        'Remove the servers of this organization first. Their applications keep running.',
        { servers },
      );
    const cancelled = await this.store.cancelQueuedDeployments(organizationId, now);
    const requestedAt = await this.store.requestTime();
    const purgeAt = immediately ? requestedAt : purgeTime(requestedAt);
    await this.store.markDeleting(organizationId, purgeAt, requestedAt);
    await this.events.publish([
      ...cancelled.map((deployment) => cancelledEvent(organizationId, deployment, actor, now)),
      createEvent({
        type: 'organization.deletion_requested',
        organizationId,
        actor,
        target: { type: 'organization', id: organizationId },
        payload: { ...payload, purgeAt: purgeAt.toISOString() },
        occurredAt: now,
      }),
    ]);
    return { purgeAt };
  }
}

function alreadyDeleting(purgeAt: Date): ConflictError {
  return new ConflictError('organization_deleting', 'This organization is being deleted.', {
    purgeAt: purgeAt.toISOString(),
  });
}

function cancelledEvent(
  organizationId: string,
  deployment: CancelledDeployment,
  actor: Actor,
  now: Date,
): DomainEvent {
  return createEvent({
    type: 'deployment.cancelled',
    organizationId,
    actor,
    target: { type: 'deployment', id: deployment.id },
    payload: {
      projectId: deployment.projectId,
      environmentId: deployment.environmentId,
      applicationId: deployment.applicationId,
      releaseId: deployment.releaseId,
      from: 'queued',
      routing: 'untouched',
      reason: 'organization_deleting',
    },
    occurredAt: now,
  });
}
