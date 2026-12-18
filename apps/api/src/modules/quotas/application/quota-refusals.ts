import { Inject, Injectable, Logger } from '@nestjs/common';
import { type Actor, createEvent } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { hourWindow, type QuotaRefusal } from '../domain/quota';

import {
  QUOTA_TRANSACTION,
  QUOTA_WINDOWS,
  type QuotaTransaction,
  type QuotaWindows,
} from './ports';

/**
 * Audits refusals at a quota (ADR 0037, section 6). A refusal changes no state, and a client in a
 * loop would turn one event per refusal into a flood: only the first of each quota, per
 * organization (or account) and UTC hour, is audited, as `quota.exceeded`. It runs in a
 * transaction of its own, after the refused command rolled back, so it must be called outside any
 * transaction. Whether the audit succeeds never changes the refusal the caller gets.
 */
@Injectable()
export class QuotaRefusals {
  private readonly logger = new Logger(QuotaRefusals.name);

  constructor(
    @Inject(QUOTA_WINDOWS) private readonly windows: QuotaWindows,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
    private readonly events: DomainEventBus,
  ) {}

  /** True when this refusal was the hour's first, and audited. */
  async record(refusal: QuotaRefusal, actor: Actor, now = new Date()): Promise<boolean> {
    const { organizationId, accountId } = refusal.subject;
    const hour = hourWindow(now);
    const subject = organizationId
      ? `organization:${organizationId}`
      : `account:${accountId ?? ''}`;
    const key = `refusal:${refusal.quota}:${subject}:${hour.start.toISOString()}`;
    const audit = async (): Promise<boolean> => {
      const claim = await this.windows.claim(key, 1, hour.end, now);
      if (!claim.allowed) return false;
      await this.events.publish([
        createEvent({
          type: 'quota.exceeded',
          occurredAt: now,
          ...(organizationId ? { organizationId } : {}),
          actor,
          target: organizationId
            ? { type: 'organization', id: organizationId }
            : { type: 'user', id: accountId ?? '' },
          payload: {
            quota: refusal.quota,
            limit: refusal.limit,
            ...(refusal.used !== undefined ? { used: refusal.used } : {}),
          },
        }),
      ]);
      return true;
    };
    try {
      return await (organizationId
        ? this.transaction.runTenant(organizationId, audit)
        : this.transaction.run(audit));
    } catch {
      // The store's errors may carry its details: never logged.
      this.logger.warn({ quota: refusal.quota }, 'a refusal at a quota could not be audited');
      return false;
    }
  }
}
