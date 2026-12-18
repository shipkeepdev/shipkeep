import { Inject, Injectable } from '@nestjs/common';
import {
  type Actor,
  ConflictError,
  createEvent,
  NotFoundError,
  type Secret,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { AuthenticationError } from '../../identity/domain/identity-policy';
import { EXPORT_INTERVAL_MS, exportRetryAfterSeconds, purgeTime } from '../domain/privacy';

import { ACCOUNT_DELETION_STORE, type AccountDeletionStore, type OwnedOrganization } from './ports';

/** An export asked within the hour of the last one: how long to wait. */
export class ExportTooSoon extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('one export an hour');
    this.name = 'ExportTooSoon';
  }
}

/**
 * Deleting an account (ADR 0037, section 8, #709). The request needs the password, the second
 * factor and a confirmation of `account.delete` with the address typed (CLAUDE.md rule 7). It is
 * refused while the account alone owns an organization that is not being deleted. At once the
 * account is `deleting`: every session, API token and pending link ends. Seven days later the
 * purge removes it (`PurgeRunner`); until then, signing in offers to keep it.
 */
@Injectable()
export class AccountDeletion {
  constructor(
    @Inject(ACCOUNT_DELETION_STORE) private readonly store: AccountDeletionStore,
    private readonly authority: AccountMutationAuthority,
    private readonly confirmations: ConfirmationVerifier,
    private readonly events: DomainEventBus,
  ) {}

  async request(
    context: SecurityContext,
    password: Secret,
    factor: MfaProofInput,
    confirmation: Secret,
    now = new Date(),
  ): Promise<{ purgeAt: Date }> {
    // A browser session only: an API token never deletes the account that issued it.
    if (context.apiCredential) throw new AuthenticationError();
    // One transaction under the account's lock: the factor and the confirmation are spent only if
    // the account becomes `deleting`.
    return this.authority.reauthenticated(
      context,
      password,
      factor,
      async () => {
        const userId = context.userId;
        await this.store.account(userId, () =>
          this.confirmations.consume(
            confirmation,
            { organizationId: userId, action: 'account.delete', target: userId },
            userId,
            now,
          ),
        );
        await this.assertNotSoleOwner(userId);
        // Last, under the backup gate's lock: the request is dated once it holds it.
        const requestedAt = await this.store.requestTime();
        const purgeAt = purgeTime(requestedAt);
        await this.store.markDeleting(userId, purgeAt, requestedAt);
        await this.events.publish([
          deletionRequested(userId, { kind: 'user', id: userId, ip: context.ip }, purgeAt, now),
        ]);
        return { purgeAt };
      },
      now,
    );
  }

  /**
   * Records an export of the account's data, with its password and second factor: one an hour,
   * audited as `identity.exported` before anything is read. The caller then streams the export
   * (`AccountExport`) outside this transaction.
   */
  async authorizeExport(
    context: SecurityContext,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<void> {
    if (context.apiCredential) throw new AuthenticationError();
    // Before the password is checked, so that a refusal spends no second factor.
    const wait = exportRetryAfterSeconds(
      await this.store.account(context.userId, () => this.store.lastExport(context.userId)),
      now,
    );
    if (wait > 0) throw new ExportTooSoon(wait);
    await this.authority.reauthenticated(
      context,
      password,
      factor,
      async () => {
        const since = new Date(now.getTime() - EXPORT_INTERVAL_MS);
        // Another export of the account won the hour meanwhile.
        if (!(await this.store.claimExport(context.userId, since, now)))
          throw new ConflictError('export_too_soon', 'One export an hour. Try again later.');
        await this.events.publish([
          createEvent({
            type: 'identity.exported',
            actor: { kind: 'user', id: context.userId, ip: context.ip },
            target: { type: 'user', id: context.userId },
            payload: {},
            occurredAt: now,
          }),
        ]);
      },
      now,
    );
  }

  /**
   * Records an export the operator's command makes of an account (#707), audited with `actor`;
   * the command then writes `AccountExport.document` to a non-terminal output. No interval: the
   * operator answers a request.
   */
  async recordExportForOperator(userId: string, actor: Actor, now = new Date()): Promise<void> {
    await this.store.transaction(async () => {
      if ((await this.store.lockAccount(userId)) === null) throw new NotFoundError('account');
      await this.events.publish([
        createEvent({
          type: 'identity.exported',
          actor,
          target: { type: 'user', id: userId },
          payload: {},
          occurredAt: now,
        }),
      ]);
    });
  }

  /**
   * Schedules an active account's purge for the operator's command (#707), audited with `actor`:
   * seven days from now, or, with `immediately` (`--now`), at the next backup (a purge waits for a
   * backup that began after the request). Refused, as on the account's own request, while it alone
   * owns an organization. The command checks the address typed again (`--confirm`) before.
   */
  async requestAsOperator(
    userId: string,
    actor: Actor,
    options: { readonly immediately: boolean },
    now = new Date(),
  ): Promise<{ purgeAt: Date }> {
    return this.store.transaction(async () => {
      const status = await this.store.lockAccount(userId);
      if (status === null) throw new NotFoundError('account');
      if (status !== 'active')
        throw new ConflictError(
          'account_not_active',
          'Only an active account can be deleted. A suspended one is unsuspended first.',
        );
      await this.assertNotSoleOwner(userId);
      const requestedAt = await this.store.requestTime();
      const purgeAt = options.immediately ? requestedAt : purgeTime(requestedAt);
      await this.store.markDeleting(userId, purgeAt, requestedAt);
      await this.events.publish([deletionRequested(userId, actor, purgeAt, now)]);
      return { purgeAt };
    });
  }

  /**
   * Under the account's lock, and each organization's in id order: two owners of one
   * organization asking at once never both leave it ownerless.
   */
  private async assertNotSoleOwner(userId: string): Promise<void> {
    const owned = await this.store.account(userId, () => this.store.ownedOrganizations(userId));
    const blocking: OwnedOrganization[] = [];
    for (const organization of owned) {
      const { otherOwner, deleting } = await this.store.tenant(organization.id, () =>
        this.store.ownership(organization.id, userId),
      );
      if (!otherOwner && !deleting) blocking.push(organization);
    }
    if (blocking.length)
      throw new ConflictError(
        'account_sole_owner',
        'This account alone owns these organizations: hand each one over to another owner, or ' +
          'delete it, first.',
        {
          organizations: blocking.map(({ id, name, slug }) => ({ id, name, slug })),
        },
      );
  }
}

export function deletionRequested(
  userId: string,
  actor: Actor,
  purgeAt: Date,
  now: Date,
): ReturnType<typeof createEvent> {
  return createEvent({
    type: 'identity.deletion_requested',
    actor,
    target: { type: 'user', id: userId },
    payload: { purgeAt: purgeAt.toISOString() },
    occurredAt: now,
  });
}
