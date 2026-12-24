import { Inject, Injectable } from '@nestjs/common';
import { organizationSuspensionReason } from '@shipkeep/domain';

import {
  QUOTA_DEFAULTS,
  QUOTA_STORE,
  QUOTA_TRANSACTION,
  type QuotaDefaults,
  type QuotaStore,
  type QuotaTransaction,
} from '../../quotas/application/ports';
import { effectiveLimits } from '../../quotas/domain/quota';
import type { Journey } from '../domain/journey';
import {
  heaviestFirst,
  logBytesOn,
  quotasText,
  registryBytesOf,
  type UsageRow,
} from '../domain/usage';

import { OPERATOR_REPORT_STORE, type OperatorReportStore, type SystemEvent } from './ports';

const DAY_MS = 86_400_000;
/** Events read per page of `audit system`: memory stays bounded whatever the log holds. */
export const SYSTEM_EVENTS_PAGE = 500;

/**
 * The operator's reports (ADR 0037, section 5): the usage of each organization, to find an
 * outlier, the way of each to its first application online, and the audit events of no
 * organization, which no role of the API can read (SPEC 4).
 * They read and change nothing else, and are not audited.
 */
@Injectable()
export class OperatorReports {
  constructor(
    @Inject(OPERATOR_REPORT_STORE) private readonly store: OperatorReportStore,
    @Inject(QUOTA_STORE) private readonly quotas: QuotaStore,
    @Inject(QUOTA_DEFAULTS) private readonly defaults: QuotaDefaults,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
  ) {}

  /**
   * Every organization, the heaviest first; the first `top` only when given. Its images and the
   * day's logs are what the quotas stored (#621), and its limits those in force: the report
   * measures nothing itself. Each organization is read in one transaction of its own scope.
   */
  async usage(top?: number, now = new Date()): Promise<UsageRow[]> {
    const since = new Date(now.getTime() - DAY_MS);
    const rows: UsageRow[] = [];
    for (const organization of await this.store.organizations()) {
      const id = organization.id;
      const { usage, stored, overrides } = await this.transaction.runTenant(id, async () => ({
        usage: await this.store.usage(id, since, now),
        stored: await this.quotas.usage(id),
        overrides: await this.quotas.overrides(id),
      }));
      rows.push({
        id,
        slug: organization.slug,
        suspension: organizationSuspensionReason(organization.suspension),
        servers: usage.servers,
        deployments24h: usage.deployments,
        registryBytes: registryBytesOf(stored),
        logBytesToday: logBytesOn(stored, now),
        quotas: quotasText(effectiveLimits(this.defaults.organization, overrides), overrides),
      });
    }
    rows.sort(heaviestFirst);
    return top === undefined ? rows : rows.slice(0, top);
  }

  /**
   * The steps of each organization to its first application online, the newest organization first;
   * only those created from `since` when given.
   */
  async journeys(since?: Date): Promise<Journey[]> {
    const journeys: Journey[] = [];
    for (const { id, slug, createdAt } of await this.store.organizations())
      if (!since || createdAt >= since)
        journeys.push({ id, slug, createdAt, ...(await this.store.journey(id)) });
    return journeys.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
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
