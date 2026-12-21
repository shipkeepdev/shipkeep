import { Inject, Injectable } from '@nestjs/common';
import { createEvent, InvalidInputError, NotFoundError, Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  CONFIRMATION_KEY_PROVIDER,
  type ConfirmationKeyProvider,
} from '../../fleet/application/ports';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  CONFIRMABLE_ACTIONS,
  compactToken,
  type ConfirmationClaims,
  confirmationClaims,
  confirmationNameMatches,
  type ConfirmationRequest,
  isAccountAction,
  isTenantAction,
  signingInput,
} from '../domain/confirmation-token';

import { ConfirmationTargets } from './confirmation-targets';
import {
  CONFIRMATION_STORE,
  CONFIRMATION_TRANSACTION,
  type ConfirmationStore,
  type ConfirmationTransaction,
} from './ports';

/**
 * Issues confirmation tokens (SPEC 3.6) after the requester typed the resource's exact current
 * name. The requester must hold the action's permission now; the destructive command checks it
 * again when it consumes the token.
 */
@Injectable()
export class ConfirmationCommands {
  constructor(
    @Inject(CONFIRMATION_STORE) private readonly store: ConfirmationStore,
    @Inject(CONFIRMATION_TRANSACTION) private readonly transaction: ConfirmationTransaction,
    @Inject(CONFIRMATION_KEY_PROVIDER) private readonly keys: ConfirmationKeyProvider,
    private readonly targets: ConfirmationTargets,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
    private readonly suspensions: OrganizationSuspensions,
    private readonly legal: LegalAcceptances,
  ) {}

  async issue(
    context: SecurityContext,
    input: {
      organizationId: string;
      action: string;
      target: string;
      typedName: string;
      /**
       * Asked on the environment's route (#908): the target must live in that environment, and the
       * action must be one of an environment. A token scoped to the environment reaches it.
       */
      environment?: { projectId: string; environmentId: string };
    },
    now = new Date(),
  ): Promise<{ id: string; token: Secret; expiresAt: Date }> {
    // An action on the account itself is confirmed on the account's route, never an organization's.
    if (!isTenantAction(input.action)) throw unknownAction();
    // A suspended organization may still be deleted (ADR 0037, section 7), and so may one whose
    // owner has new terms to accept (section 9): its route is open, and the confirmation of that
    // deletion with it. Every other action stays refused, the terms first, before anything is
    // read, as the guard refuses the routes those actions serve.
    if (input.action !== 'organization.delete') {
      await this.legal.requireAccount(context.userId);
      await this.suspensions.assertNotSuspended(input.organizationId);
    }
    const request: ConfirmationRequest = {
      organizationId: input.organizationId,
      action: input.action,
      target: input.target,
    };
    const { permission, scope: level } = CONFIRMABLE_ACTIONS[input.action];
    if (input.environment && level !== 'environment') throw unknownAction();
    // An environment-scoped action is authorized where its target lives, so the target is read
    // first. Nothing is answered from this read: an unknown target and a target the requester
    // may not act on both end as the same missing resource.
    const located =
      level === 'environment'
        ? await this.transaction.runTenant(request.organizationId, () =>
            this.targets.resolve(request),
          )
        : null;
    if (level === 'environment' && !located?.environment) throw new NotFoundError('resource');
    // Another environment's target is as unknown as no target: the route's scope is not the target's.
    if (
      input.environment &&
      (located?.environment?.projectId !== input.environment.projectId ||
        located.environment.environmentId !== input.environment.environmentId)
    )
      throw new NotFoundError('resource');
    const scope = { organizationId: request.organizationId, ...located?.environment };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, scope);
        const resource = await this.transaction.runTenant(request.organizationId, () =>
          this.targets.resolve(request),
        );
        if (!resource) throw new NotFoundError('resource');
        if (!confirmationNameMatches(input.typedName, resource.name))
          throw new InvalidInputError(
            'confirmation_name_mismatch',
            'Type the exact current name of the resource to confirm.',
          );
        const id = uuidv7();
        const claims = confirmationClaims({ id, request, userId: context.userId, now });
        const expiresAt = new Date(claims.exp * 1000);
        await this.transaction.runTenant(request.organizationId, () =>
          this.store.insert({
            id,
            ...request,
            userId: context.userId,
            issuedAt: new Date(claims.iat * 1000),
            expiresAt,
            usedAt: null,
          }),
        );
        await this.events.publish([
          createEvent({
            type: 'confirmation.issued',
            organizationId: request.organizationId,
            // The API token when one made the request, as for every resource mutation.
            actor: resourceActor(context),
            target: { type: 'confirmation', id },
            payload: { action: request.action, target: request.target },
            occurredAt: now,
          }),
        ]);
        return { id, token: await this.sign(claims), expiresAt };
      },
      { permission, target: scope },
    );
  }

  /**
   * Issues a confirmation of an action on the requester's own account (ADR 0037, section 8), from
   * a browser session: the target is the account's id, the name typed its address. It belongs to
   * no organization; its claims carry the account's id as `org`. Audited as an account event.
   */
  async issueForAccount(
    context: SecurityContext,
    input: { action: string; target: string; typedName: string },
    now = new Date(),
  ): Promise<{ id: string; token: Secret; expiresAt: Date }> {
    if (!isAccountAction(input.action)) throw unknownAction();
    // Another account is as unknown as no account.
    if (input.target !== context.userId || context.apiCredential)
      throw new NotFoundError('resource');
    const request: ConfirmationRequest = {
      organizationId: context.userId,
      action: input.action,
      target: input.target,
    };
    return this.accounts.run(context, () =>
      this.transaction.runAccountDiscovery(context.userId, async () => {
        const resource = await this.targets.resolve(request);
        if (!resource) throw new NotFoundError('resource');
        if (!confirmationNameMatches(input.typedName, resource.name))
          throw new InvalidInputError(
            'confirmation_name_mismatch',
            'Type the exact current name of the resource to confirm.',
          );
        const id = uuidv7();
        const claims = confirmationClaims({ id, request, userId: context.userId, now });
        const expiresAt = new Date(claims.exp * 1000);
        await this.store.insert({
          id,
          ...request,
          userId: context.userId,
          issuedAt: new Date(claims.iat * 1000),
          expiresAt,
          usedAt: null,
        });
        await this.events.publish([
          createEvent({
            type: 'confirmation.issued',
            actor: { kind: 'user', id: context.userId, ip: context.ip },
            target: { type: 'confirmation', id },
            payload: { action: request.action, target: request.target },
            occurredAt: now,
          }),
        ]);
        return { id, token: await this.sign(claims), expiresAt };
      }),
    );
  }

  private async sign(claims: ConfirmationClaims): Promise<Secret> {
    const message = signingInput(claims);
    const signature = await this.keys.signConfirmation(Buffer.from(message, 'utf8'));
    return new Secret(compactToken(message, signature));
  }
}

function unknownAction(): InvalidInputError {
  return new InvalidInputError('unknown_confirmation_action', 'This action needs no confirmation.');
}
