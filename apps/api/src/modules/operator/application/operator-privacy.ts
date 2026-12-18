import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, NotFoundError, OPERATOR_ACTOR } from '@shipkeep/domain';

import { confirmationNameMatches } from '../../confirmations/domain/confirmation-token';
import { FleetAdministration } from '../../fleet/application/fleet-administration';
import { normalizeEmail } from '../../identity/domain/identity-policy';
import { AccountDeletion } from '../../privacy/application/account-deletion';
import { AccountExport } from '../../privacy/application/account-export';
import { OrganizationDeletion } from '../../privacy/application/organization-deletion';
import { OrganizationExport } from '../../privacy/application/organization-export';

import { OPERATOR_STORE, type OperatorAccount, type OperatorStore } from './ports';

/** An export recorded for the operator, and its text, read page by page as it is written. */
export interface OperatorExport {
  readonly text: AsyncIterable<string>;
}

/**
 * The operator's answers to a request about an account or an organization (ADR 0037, sections 5
 * and 8), over the services the owners use from the interface: an export or a deletion. Run
 * from the control plane's command line, which no route reaches. Each change is one transaction
 * with its audit, by the actor `operator`: a failed audit changes nothing.
 */
@Injectable()
export class OperatorPrivacy {
  constructor(
    @Inject(OPERATOR_STORE) private readonly store: OperatorStore,
    private readonly accountDeletion: AccountDeletion,
    private readonly accountExport: AccountExport,
    private readonly organizationDeletion: OrganizationDeletion,
    private readonly organizationExport: OrganizationExport,
    private readonly fleet: FleetAdministration,
  ) {}

  /**
   * Records an export of the account, whatever its status, audited as `identity.exported`; its
   * text is read afterwards, page by page, each page a transaction of its own.
   */
  async exportAccount(
    emailInput: string,
    now = new Date(),
  ): Promise<OperatorExport & { email: string }> {
    const account = await this.store.transaction(async () => {
      const found = await this.account(emailInput);
      await this.accountDeletion.recordExportForOperator(found.id, OPERATOR_ACTOR, now);
      return found;
    });
    return { email: account.email, text: this.accountExport.document(account.id, now) };
  }

  /**
   * Asks for an active account's deletion: its sessions, API tokens and links end at once, and it
   * is purged after the grace period, or with `immediately` at the next backup that succeeds.
   * Refused while it alone owns an organization. The command checked the address typed twice.
   */
  deleteAccount(
    emailInput: string,
    immediately: boolean,
    now = new Date(),
  ): Promise<{ email: string; purgeAt: Date }> {
    return this.store.transaction(async () => {
      const account = await this.account(emailInput);
      const { purgeAt } = await this.accountDeletion.requestAsOperator(
        account.id,
        OPERATOR_ACTOR,
        { immediately },
        now,
      );
      return { email: account.email, purgeAt };
    });
  }

  /** Records an export of the organization, audited in its log as `organization.exported`. */
  async exportOrganization(
    organizationId: string,
    now = new Date(),
  ): Promise<OperatorExport & { slug: string }> {
    const slug = await this.store.transaction(() =>
      this.store.inOrganization(organizationId, async () => {
        const organization = await this.store.lockOrganization(organizationId);
        if (!organization) throw new NotFoundError('Organization');
        await this.organizationExport.recordForOperator(organizationId, OPERATOR_ACTOR, now);
        return organization.slug;
      }),
    );
    return { slug, text: this.organizationExport.lines(organizationId, now) };
  }

  /**
   * Asks for an organization's deletion once its slug was typed again (`--confirm`, CLAUDE.md
   * rule 7). Its servers are removed first, as the fleet removes one: their certificates are
   * revoked, and nothing on them is touched (ADR 0037, section 8). Then its queued deployments
   * are cancelled and it is purged after the grace period, or with `immediately` at the next
   * backup that succeeds. One transaction: a refusal removes no server.
   */
  deleteOrganization(
    organizationId: string,
    confirmation: string,
    immediately: boolean,
    now = new Date(),
  ): Promise<{
    slug: string;
    purgeAt: Date;
    servers: readonly { id: string; name: string }[];
  }> {
    return this.store.transaction(() =>
      this.store.inOrganization(organizationId, async () => {
        const organization = await this.store.lockOrganization(organizationId);
        if (!organization) throw new NotFoundError('Organization');
        if (!confirmationNameMatches(confirmation, organization.slug))
          throw new ConflictError(
            'confirmation_mismatch',
            "The slug given to --confirm is not this organization's: nothing was changed.",
          );
        const servers = await this.fleet.removeAllForOperator(organizationId, OPERATOR_ACTOR, now);
        const { purgeAt } = await this.organizationDeletion.requestAsOperator(
          organizationId,
          OPERATOR_ACTOR,
          { immediately },
          now,
        );
        return { slug: organization.slug, purgeAt, servers };
      }),
    );
  }

  /** The account with this address, locked until the transaction ends, whatever its status. */
  private async account(emailInput: string): Promise<OperatorAccount> {
    const account = await this.store.lockAccount(normalizeEmail(emailInput));
    if (!account) throw new NotFoundError('Account');
    return account;
  }
}
