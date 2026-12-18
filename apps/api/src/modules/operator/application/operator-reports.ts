import { Inject, Injectable } from '@nestjs/common';
import { organizationSuspensionReason } from '@shipkeep/domain';

import { heaviestFirst, type UsageRow } from '../domain/usage';

import { OPERATOR_REPORT_STORE, type OperatorReportStore, type SystemEvent } from './ports';

const DAY_MS = 86_400_000;
/** Events read per page of `audit system`: memory stays bounded whatever the log holds. */
export const SYSTEM_EVENTS_PAGE = 500;

/**
 * The operator's reports (ADR 0037, section 5): the usage of each organization, to find an
 * outlier, and the audit events of no organization, which no role of the API can read (SPEC 4).
 * They read and change nothing else, and are not audited.
 */
@Injectable()
export class OperatorReports {
  constructor(@Inject(OPERATOR_REPORT_STORE) private readonly store: OperatorReportStore) {}

  /** Every organization, the heaviest first; the first `top` only when given. */
  async usage(top?: number, now = new Date()): Promise<UsageRow[]> {
    const since = new Date(now.getTime() - DAY_MS);
    const rows: UsageRow[] = [];
    for (const organization of await this.store.organizations()) {
      const usage = await this.store.usage(organization.id, since, now);
      rows.push({
        id: organization.id,
        slug: organization.slug,
        suspension: organizationSuspensionReason(organization.suspension),
        servers: usage.servers,
        deployments24h: usage.deployments,
        // Measured with the quotas (#621).
        registryBytes: null,
        logBytesToday: null,
        quotas: null,
      });
    }
    rows.sort(heaviestFirst);
    return top === undefined ? rows : rows.slice(0, top);
  }

  /**
   * The events of no organization from `since`, oldest first, page by page. They are ordered by
   * their time, then their id: an id is drawn when an event is recorded, which may come after an
   * event that happened later, for a command that waited for a lock.
   */
  async *systemEvents(since?: Date): AsyncGenerator<SystemEvent> {
    let after: { createdAt: Date; id: string } | undefined;
    for (;;) {
      const page = await this.store.systemEvents(since, after, SYSTEM_EVENTS_PAGE);
      yield* page;
      const last = page.at(-1);
      if (!last || page.length < SYSTEM_EVENTS_PAGE) return;
      after = { createdAt: last.createdAt, id: last.id };
    }
  }
}

/** One JSON line: JSON escapes every line end a value holds. */
export function systemEventLine(event: SystemEvent): string {
  return JSON.stringify({
    id: event.id,
    createdAt: event.createdAt.toISOString(),
    action: event.action,
    actorKind: event.actorKind,
    actorId: event.actorId,
    ip: event.ip,
    targetType: event.targetType,
    targetId: event.targetId,
    metadata: event.metadata,
  });
}
