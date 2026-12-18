import { Inject, Injectable, Logger, type OnModuleDestroy, Optional } from '@nestjs/common';
import { createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { dayWindow, utcDay } from '../domain/quota';

import { QUOTA_STORE, QUOTA_TRANSACTION, type QuotaStore, type QuotaTransaction } from './ports';
import { QuotaLimits } from './quota-limits';

/** How often an organization's count is written, at its next batch. */
export const LOG_VOLUME_FLUSH_MS = 60_000;
export const LOG_VOLUME_FLUSH = Symbol('LogVolumeFlushMs');

interface DayCount {
  /** `YYYY-MM-DD`, UTC. */
  readonly day: string;
  /** The day's bytes: those stored when this process began counting it, and its own since. */
  bytes: number;
  /** This process's bytes not written yet. */
  pending: number;
  /** The day's volume was reached in this process, and announced. */
  reached: boolean;
  /** When this process last wrote it, on its clock. */
  writtenAt: number;
}

/**
 * The log volume of each organization per UTC day (ADR 0037, section 6), counted as ADR 0029
 * charges a batch: all its bytes, at least 16 KiB. The count lives in memory and is written with
 * the first batch a minute after the last write, and when the process stops, so a restart can
 * forget up to a minute of it. No timer runs: a process that receives no logs writes nothing. Past the day's volume, batches are
 * acknowledged and dropped, so agents move on; they stay in Docker's files on their server for a
 * while, and the log view marks the gap. Reaching it is audited once a day, as
 * `observability.log_volume_reached`. No log line already kept is ever removed.
 */
@Injectable()
export class LogVolume implements OnModuleDestroy {
  private readonly logger = new Logger(LogVolume.name);
  private readonly days = new Map<string, DayCount>();
  private readonly loading = new Map<string, Promise<DayCount>>();

  constructor(
    private readonly limits: QuotaLimits,
    @Inject(QUOTA_STORE) private readonly store: QuotaStore,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
    private readonly events: DomainEventBus,
    @Optional() @Inject(LOG_VOLUME_FLUSH) private readonly flushMs: number = LOG_VOLUME_FLUSH_MS,
  ) {}

  /**
   * Charges a batch to its organization's day, outside any transaction. False when the day's
   * volume was reached before it: the batch is dropped, and acknowledged all the same.
   */
  async admit(organizationId: string, bytes: number, now = new Date()): Promise<boolean> {
    const limit = (await this.limits.cached(organizationId, now.getTime())).logs;
    const count = await this.today(organizationId, now);
    if (limit !== null && count.bytes >= limit) {
      if (!count.reached) {
        count.reached = true;
        await this.announce(organizationId, count, limit, now);
      }
      return false;
    }
    count.bytes += bytes;
    count.pending += bytes;
    if (now.getTime() - count.writtenAt >= this.flushMs)
      await this.write(organizationId, count, now);
    return true;
  }

  /** Under the organization's `runTenant`: its log bytes of the day that holds `now`. */
  async usedToday(organizationId: string, now = new Date()): Promise<number> {
    const day = utcDay(now);
    const known = this.days.get(organizationId);
    if (known?.day === day) return known.bytes;
    const stored = await this.store.usage(organizationId);
    return stored?.logDay === day ? stored.logBytes : 0;
  }

  /**
   * Under the organization's `runTenant`: the lines dropped since a day's volume was last
   * reached, until that day ended.
   */
  async gap(organizationId: string): Promise<{ from: Date; until: Date } | undefined> {
    const at = (await this.store.usage(organizationId))?.logVolumeReachedAt;
    return at ? { from: at, until: dayWindow(at).end } : undefined;
  }

  /** Writes what was counted since the last write; days that ended are then forgotten. */
  async flush(now = new Date()): Promise<void> {
    const today = utcDay(now);
    for (const [organizationId, count] of this.days) {
      if (count.pending > 0) await this.write(organizationId, count, now);
      if (count.day < today && count.pending === 0 && this.days.get(organizationId) === count)
        this.days.delete(organizationId);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  private today(organizationId: string, now: Date): Promise<DayCount> {
    const day = utcDay(now);
    const known = this.days.get(organizationId);
    // A clock set back keeps counting the later day.
    if (known && known.day >= day) return Promise.resolve(known);
    const loading = this.loading.get(organizationId);
    if (loading) return loading;
    const load = this.load(organizationId, day, now, known).finally(() =>
      this.loading.delete(organizationId),
    );
    this.loading.set(organizationId, load);
    return load;
  }

  /** The day's count as stored, once the day before has written its last bytes. */
  private async load(
    organizationId: string,
    day: string,
    now: Date,
    before?: DayCount,
  ): Promise<DayCount> {
    if (before?.pending) await this.write(organizationId, before, now);
    const stored = await this.transaction.runTenant(organizationId, () =>
      this.store.usage(organizationId),
    );
    const count = {
      day,
      bytes: stored?.logDay === day ? stored.logBytes : 0,
      pending: 0,
      reached: false,
      writtenAt: now.getTime(),
    };
    this.days.set(organizationId, count);
    return count;
  }

  private async write(organizationId: string, count: DayCount, now: Date): Promise<void> {
    const bytes = count.pending;
    count.pending = 0;
    count.writtenAt = now.getTime();
    try {
      await this.transaction.runTenant(organizationId, () =>
        this.store.addLogBytes(organizationId, count.day, bytes, now),
      );
    } catch {
      count.pending += bytes;
      // The store's errors may carry its details: never logged.
      this.logger.warn(
        { organizationId },
        'the log volume could not be written; tried again later',
      );
    }
  }

  /** Records when the day's volume was reached, for the log view, and audits it once that day. */
  private async announce(
    organizationId: string,
    count: DayCount,
    limit: number,
    now: Date,
  ): Promise<void> {
    try {
      await this.transaction.runTenant(organizationId, async () => {
        if (!(await this.store.logVolumeReached(organizationId, count.day, now))) return;
        await this.events.publish([
          createEvent({
            type: 'observability.log_volume_reached',
            occurredAt: now,
            organizationId,
            actor: SYSTEM_ACTOR,
            target: { type: 'organization', id: organizationId },
            payload: { day: count.day, limit, bytes: count.bytes },
          }),
        ]);
      });
    } catch {
      // Announced again with the next batch dropped; dropping goes on meanwhile.
      count.reached = false;
      this.logger.warn({ organizationId }, 'the log volume reached could not be recorded');
    }
  }
}
