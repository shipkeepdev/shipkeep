import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DatabaseSessionsWatch,
  IDLE_SAMPLE_MS,
  LEFTOVER_CHECK_MS,
  LEFTOVER_TRIES,
} from './database-sessions';
import type { DatabaseSessions, IdleSessions, MetricsStore } from './ports';

const NOW = new Date('2026-12-11T09:00:00Z');

function harness(found: IdleSessions, idle: IdleSessions = found, store = true) {
  const asked: number[] = [];
  const sessions: DatabaseSessions = {
    idleBefore: (uptime) => {
      asked.push(uptime);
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
    // The process's uptime: PostgreSQL compares it with its own clock, not this one's.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toBeGreaterThan(0);
    expect(asked[0]).toBeLessThanOrEqual(performance.now() / 1000);
    await vi.advanceTimersByTimeAsync(LEFTOVER_CHECK_MS * 3);
    expect(asked).toHaveLength(1);
    watch.onModuleDestroy();
  });

  it('are logged as a count and an age when there are some, and not otherwise', async () => {
    const left = harness({ role: 'shipkeep_app', count: 2, oldestSeconds: 7260 });
    await left.watch.leftovers(240);
    expect(left.warnings).toEqual([
      [
        { role: 'shipkeep_app', sessions: 2, oldestSeconds: 7260 },
        expect.stringContaining('a previous control plane left them'),
      ],
    ]);
    const none = harness({ role: 'shipkeep_app', count: 0, oldestSeconds: 0 });
    await none.watch.leftovers(240);
    expect(none.warnings).toEqual([]);
  });

  it("are looked for again every minute after a failed read, logged without the store's text", async () => {
    vi.useFakeTimers();
    const warnings: unknown[][] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args);
    });
    let reads = 0;
    const watch = new DatabaseSessionsWatch(
      {
        idleBefore: () => {
          reads++;
          return Promise.reject(new Error('password authentication failed for "x"'));
        },
        idle: () => Promise.reject(new Error('x')),
      },
      null,
    );
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(LEFTOVER_CHECK_MS);
    expect(warnings).toEqual([['idle PostgreSQL sessions not read']]);
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS);
    expect(reads).toBe(2);
    // A bounded number of tries, then it gives up.
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS * LEFTOVER_TRIES * 2);
    expect(reads).toBe(LEFTOVER_TRIES);
    expect(warnings).toHaveLength(LEFTOVER_TRIES);
    watch.onModuleDestroy();
  });

  it('are not looked for again once the module is destroyed during a failing read', async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let reads = 0;
    let fail: (error: Error) => void = () => undefined;
    const watch = new DatabaseSessionsWatch(
      {
        idleBefore: () => {
          reads++;
          return new Promise((_resolve, reject) => (fail = reject));
        },
        idle: () => Promise.reject(new Error('x')),
      },
      null,
    );
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(LEFTOVER_CHECK_MS);
    expect(reads).toBe(1);
    // Destroyed while the read is under way: its failure arms nothing.
    watch.onModuleDestroy();
    fail(new Error('Prisma is disconnecting'));
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS * 5);
    expect(reads).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop being looked for once a read succeeds', async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    let reads = 0;
    const watch = new DatabaseSessionsWatch(
      {
        idleBefore: () => {
          reads++;
          return reads === 1
            ? Promise.reject(new Error('starting up'))
            : Promise.resolve({ role: 'shipkeep_app', count: 0, oldestSeconds: 0 });
        },
        idle: () => Promise.reject(new Error('x')),
      },
      null,
    );
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(LEFTOVER_CHECK_MS + IDLE_SAMPLE_MS * 5);
    expect(reads).toBe(2);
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

  it('name the step that failed: the read of PostgreSQL, or the write to VictoriaMetrics', async () => {
    const warnings: unknown[][] = [];
    vi.spyOn(Logger.prototype, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args);
    });
    const failing: MetricsStore = {
      write: () => Promise.reject(new Error('vm down at 10.0.0.5')),
      queryRange: () => Promise.resolve([]),
      queryInstant: () => Promise.resolve([]),
    };
    const idle = { role: 'shipkeep_app', count: 1, oldestSeconds: 5 };
    await new DatabaseSessionsWatch(
      { idleBefore: () => Promise.resolve(idle), idle: () => Promise.resolve(idle) },
      failing,
    ).sample(() => NOW);
    await new DatabaseSessionsWatch(
      {
        idleBefore: () => Promise.resolve(idle),
        idle: () => Promise.reject(new Error('connection refused')),
      },
      failing,
    ).sample(() => NOW);
    expect(warnings).toEqual([
      ['idle PostgreSQL sessions not written to VictoriaMetrics'],
      ['idle PostgreSQL sessions not read'],
    ]);
  });

  it('are stamped when the read answered, and skip a minute while a read still waits', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let reads = 0;
    let answer: (idle: IdleSessions) => void = () => undefined;
    const written: string[] = [];
    const watch = new DatabaseSessionsWatch(
      {
        idleBefore: () => Promise.resolve({ role: 'shipkeep_app', count: 0, oldestSeconds: 0 }),
        idle: () => {
          reads++;
          return new Promise((resolve) => (answer = resolve));
        },
      },
      {
        write: (exposition) => {
          written.push(exposition);
          return Promise.resolve();
        },
        queryRange: () => Promise.resolve([]),
        queryInstant: () => Promise.resolve([]),
      },
    );
    watch.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS);
    // A saturated pool: the read waits three more minutes, and no other sample starts meanwhile.
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS * 3);
    expect(reads).toBe(1);
    answer({ role: 'shipkeep_app', count: 4, oldestSeconds: 9 });
    await vi.advanceTimersByTimeAsync(0);
    expect(written).toEqual([
      expect.stringContaining(` ${String(NOW.getTime() + IDLE_SAMPLE_MS * 4)}\n`) as string,
    ]);
    await vi.advanceTimersByTimeAsync(IDLE_SAMPLE_MS);
    expect(reads).toBe(2);
    watch.onModuleDestroy();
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
