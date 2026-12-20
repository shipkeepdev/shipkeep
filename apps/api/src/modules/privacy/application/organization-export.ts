import { Inject, Injectable } from '@nestjs/common';
import { type Actor, ConflictError, createEvent, type Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { MfaProofInput } from '../../identity/application/mfa-crypto';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { AuthenticationError } from '../../identity/domain/identity-policy';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { EXPORT_EXCLUSIONS, EXPORT_INTERVAL_MS, exportRetryAfterSeconds } from '../domain/privacy';

import { ExportTooSoon } from './account-deletion';
import {
  EXPORT_RECORDS,
  ORGANIZATION_DELETION_STORE,
  ORGANIZATION_EXPORT_STORE,
  type OrganizationDeletionStore,
  type OrganizationExportStore,
} from './ports';

/** Records read per page: each page is a short transaction of its own. */
const PAGE = 1000;

/**
 * Exporting an organization (ADR 0037, section 8, #710): its owners, from a browser session, with
 * the password and the second factor; one export an hour; audited as `organization.exported`
 * before anything is read. The export is JSON Lines, one record a line, streamed page by page
 * without holding a transaction across the response: the organization, its members, projects,
 * environments, role bindings, its quotas and usage, applications with their configuration,
 * secrets and registry credentials by name and version only, its backup targets without their
 * credentials or keys, its backups and their schedules, by the place of
 * their archives, which stay in its bucket, its
 * GitHub App without its keys, releases, deployments, domains, servers,
 * volumes and databases without what they hold, the databases' logins by name only, and its whole
 * audit log. Never a secret value, a token, a hash or a key.
 */
@Injectable()
export class OrganizationExport {
  constructor(
    @Inject(ORGANIZATION_EXPORT_STORE) private readonly store: OrganizationExportStore,
    @Inject(ORGANIZATION_DELETION_STORE) private readonly organizations: OrganizationDeletionStore,
    private readonly authority: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  async authorize(
    context: SecurityContext,
    organizationId: string,
    password: Secret,
    factor: MfaProofInput,
    now = new Date(),
  ): Promise<void> {
    if (context.apiCredential) throw new AuthenticationError();
    // Before the password is checked, so that a refusal spends no second factor. The route has
    // checked the owner already; this read answers nothing else.
    const wait = exportRetryAfterSeconds(
      await this.organizations.tenant(organizationId, () => this.store.lastExport(organizationId)),
      now,
    );
    if (wait > 0) throw new ExportTooSoon(wait);
    await this.authority.reauthenticated(
      context,
      password,
      factor,
      () =>
        this.organizations.tenant(organizationId, async () => {
          await this.access.require(context.userId, 'organization.delete', { organizationId });
          await this.record(
            organizationId,
            { kind: 'user', id: context.userId, ip: context.ip },
            now,
          );
        }),
      now,
    );
  }

  /**
   * Records an export the operator's command makes (#707), audited with `actor`: no interval, the
   * operator answers a request. Runs its own tenant transaction.
   */
  recordForOperator(organizationId: string, actor: Actor, now = new Date()): Promise<void> {
    return this.organizations.tenant(organizationId, () =>
      this.record(organizationId, actor, now, true),
    );
  }

  /** The export, line after line; call it once `authorize` or `recordForOperator` recorded it. */
  async *lines(organizationId: string, now = new Date()): AsyncGenerator<string> {
    yield line({
      type: 'export',
      format: 'shipkeep.organization-export',
      version: 1,
      organizationId,
      exportedAt: now.toISOString(),
      notIncluded: EXPORT_EXCLUSIONS,
    });
    for (const kind of EXPORT_RECORDS) {
      let after: string | undefined;
      for (;;) {
        const records = await this.store.page(organizationId, kind, after, PAGE);
        if (!records.length) break;
        yield records.map((record) => line({ type: kind, ...record })).join('');
        after = records.at(-1)?.id;
        if (records.length < PAGE) break;
      }
    }
  }

  private async record(
    organizationId: string,
    actor: Actor,
    now: Date,
    operator = false,
  ): Promise<void> {
    const since = new Date(now.getTime() - (operator ? 0 : EXPORT_INTERVAL_MS));
    // Another owner's export won the hour meanwhile.
    if (!(await this.store.claimExport(organizationId, since, now)))
      throw new ConflictError('export_too_soon', 'One export an hour. Try again later.');
    await this.events.publish([
      createEvent({
        type: 'organization.exported',
        organizationId,
        actor,
        target: { type: 'organization', id: organizationId },
        payload: {},
        occurredAt: now,
      }),
    ]);
  }
}

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}
