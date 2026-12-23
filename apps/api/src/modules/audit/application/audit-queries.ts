import { Inject, Injectable } from '@nestjs/common';

import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  API_TOKEN_LABELS,
  type ApiTokenLabel,
  type ApiTokenLabels,
} from '../../identity/application/api-token-labels';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import type { AuditRecord } from '../domain/audit-record';

import { AUDIT_EVENT_READER, type AuditEventReader, type AuditFilter } from './audit-event-reader';

/** Largest export in one response; the caller narrows the period to get the rest. */
export const AUDIT_EXPORT_LIMIT = 10_000;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** An event as its organization reads it. */
export interface AuditLine extends AuditRecord {
  /** The API token that acted. Null for another actor, or once the token went with its account. */
  readonly token: ApiTokenLabel | null;
}

/**
 * Scoped audit reads (PLAN M2.4a). Organization owners and admins hold `audit.read`; scoped API
 * tokens may carry it for exports. Account and system events are never returned (M2.3g2).
 */
@Injectable()
export class AuditQueries {
  constructor(
    @Inject(AUDIT_EVENT_READER) private readonly reader: AuditEventReader,
    @Inject(API_TOKEN_LABELS) private readonly tokens: ApiTokenLabels,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
  ) {}

  page(
    context: SecurityContext,
    organizationId: string,
    filter: AuditFilter,
    beforeId: string | undefined,
    limit: number,
  ): Promise<AuditLine[]> {
    return this.read(context, organizationId, async () =>
      this.named(
        await this.reader.page(organizationId, filter, beforeId, Math.min(Math.max(limit, 1), 100)),
      ),
    );
  }

  /** At most AUDIT_EXPORT_LIMIT events; `truncated` reports that older matches remain. */
  async export(
    context: SecurityContext,
    organizationId: string,
    filter: AuditFilter,
  ): Promise<{ events: AuditLine[]; truncated: boolean }> {
    const events = await this.read(context, organizationId, async () =>
      this.named(await this.reader.page(organizationId, filter, undefined, AUDIT_EXPORT_LIMIT + 1)),
    );
    return {
      events: events.slice(0, AUDIT_EXPORT_LIMIT),
      truncated: events.length > AUDIT_EXPORT_LIMIT,
    };
  }

  private async named(records: readonly AuditRecord[]): Promise<AuditLine[]> {
    const used = (record: AuditRecord): string | null =>
      record.actorKind === 'api_token' && record.actorId !== null && UUID.test(record.actorId)
        ? record.actorId
        : null;
    const ids = new Set(records.map(used).filter((id) => id !== null));
    const labels = await this.tokens.of([...ids]);
    return records.map((record) => ({ ...record, token: labels.get(used(record) ?? '') ?? null }));
  }

  private read<T>(
    context: SecurityContext,
    organizationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const target = { organizationId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'audit.read', target);
        return operation();
      },
      { permission: 'audit.read', target },
    );
  }
}
