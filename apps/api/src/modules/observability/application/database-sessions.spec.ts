import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DatabaseSessionsWatch, IDLE_SAMPLE_MS, LEFTOVER_CHECK_MS } from './database-sessions';
import type { DatabaseSessions, IdleSessions, MetricsStore } from './ports';

const NOW = new Date('2026-12-11T09:00:00Z');

function harness(found: IdleSessions, idle: IdleSessions = found, store = true) {
  const asked: Date[] = [];
  const sessions: DatabaseSessions = {
    idleBefore: (before) => {
      asked.push(before);
      return Promise.resolve(found);
    },
    idle: () => Promise.resolve(idle),
  };
  const written: string[] = [];
  const metrics: MetricsStore = {
    write: (exposition) => {
      written.push(exposition);
      return Promise.resolve();
    },
    queryRange: () => Promise.resolve([]),
    queryInstant: () => Promise.resolve([]),
  };
  const warnings: unknown[][] = [];
  vi.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => {
    warnings.push(args);
  });
  return {
    asked,
    written,
    warnings,
    watch: new DatabaseSessionsWatch(sessions, store ? metrics : null),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the sessions a previous control plane left (#626)', () => {
  it('are looked for once, three minutes after the start, among those that began before it', async () => {
    vi.useFakeTimers();
    const { asked, watch } = harness({ role: 'shipkeep_app', count: 0, oldestSeconds: 0 });
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(LEFTOVER_CHECK_MS - 1);
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(asked).toEqual([new Date(performance.timeOrigin)]);
    await vi.advanceTimersByTimeAsync(LEFTOVER_CHECK_MS * 3);
    expect(asked).toHaveLength(1);
    watch.onModuleDestroy();
  });

  it('are logged as a count and an age when there are some, and not otherwise', async () => {
    const left = harness({ role: 'shipkeep_app', count: 2, oldestSeconds: 7260 });
    await left.watch.leftovers(NOW);
    expect(left.warnings).toEqual([
      [
        { role: 'shipkeep_app', sessions: 2, oldestSeconds: 7260 },
        expect.stringContaining('a previous control plane left them'),
      ],
    ]);
    const none = harness({ role: 'shipkeep_app', count: 0, oldestSeconds: 0 });
    await none.watch.leftovers(NOW);
    expect(none.warnings).toEqual([]);
  });

  it("end in a log line without the store's text when the read fails", async () => {
    vi.useFakeTimers();
    const warnings: unknown[][] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args);
    });
    const watch = new DatabaseSessionsWatch(
      {
        idleBefore: () => Promise.reject(new Error('password authentication failed for "x"')),
        idle: () => Promise.reject(new Error('x')),
      },
      null,
    );
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(LEFTOVER_CHECK_MS);
    expect(warnings).toEqual([['idle PostgreSQL sessions not read']]);
    watch.onModuleDestroy();
  });
});

describe('the idle sessions as metrics (#626)', () => {
  it('are written every minute: how many, and how long the oldest has been idle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { written, watch } = harness(
      { role: 'shipkeep_app', count: 0, oldestSeconds: 0 },
      { role: 'shipkeep_app', count: 3, oldestSeconds: 95 },
    );
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS);
    const at = String(NOW.getTime() + IDLE_SAMPLE_MS);
    expect(written).toEqual([
      `shipkeep_postgres_idle_sessions{role="shipkeep_app"} 3 ${at}\n` +
        `shipkeep_postgres_oldest_idle_seconds{role="shipkeep_app"} 95 ${at}\n`,
    ]);
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS);
    expect(written).toHaveLength(2);
    watch.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS * 3);
    expect(written).toHaveLength(2);
  });

  it('are not sampled without a metrics store', async () => {
    vi.useFakeTimers();
    const { written, watch } = harness(
      { role: 'shipkeep_app', count: 0, oldestSeconds: 0 },
      { role: 'shipkeep_app', count: 3, oldestSeconds: 95 },
      false,
    );
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS * 2);
    expect(written).toEqual([]);
    watch.onModuleDestroy();
  });
});
