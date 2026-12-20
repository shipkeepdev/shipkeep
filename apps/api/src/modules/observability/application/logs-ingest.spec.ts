import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { LogBatchSchema, LogEntrySchema, LogStream } from '@shipkeep/proto-ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LogDelivery, LogBatches } from '../../fleet/application/log-batches';
import { LogsBusyError } from '../../fleet/domain/logs-not-kept';
import { quotaWorld } from '../../../testing/memory-quotas';
import { LogVolume } from '../../quotas/application/log-volume';
import { QuotaLimits } from '../../quotas/application/quota-limits';
import { UNLIMITED } from '../../quotas/domain/quota';
import { LOG_RATE, type LogRecord, MAX_LOG_WAIT_MS } from '../domain/logs';

import type { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';

import { LogsIngest } from './logs-ingest';
import type { LogsStore, MetricsTargets, MetricsTransaction } from './ports';

const NOW = new Date('2026-11-24T12:00:00Z');
const node = { organizationId: 'o1', nodeId: 'n1', serial: '01' };

/** A delivery whose stream lasts, unless the test ends it. */
function delivery(stillAllowed = () => Promise.resolve()): LogDelivery & { end(): void } {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    stillAllowed,
    end: () => {
      controller.abort(new Error('stream ended'));
    },
  };
}
const kept = delivery();

function world(
  store: LogsStore | null,
  sleep?: 'real',
  limits?: { readonly waits: number; readonly writes: number },
  /** The organization's log volume a day (ADR 0037); none by default. */
  logs: number | null = null,
  suspended = false,
) {
  const batches = new LogBatches();
  const asked: string[][] = [];
  const actions: string[][] = [];
  const slept: number[] = [];
  const targets = {
    onNode: (_org: string, _node: string, containers: readonly string[]) => {
      asked.push([...containers]);
      return Promise.resolve({
        containers: [
          {
            container: 'sk-web-r1-0',
            replica: 2,
            projectId: 'p',
            environmentId: 'e',
            applicationId: 'a',
          },
        ],
        hosts: [],
      });
    },
    actionsOnNode: (_org: string, _node: string, named: readonly string[]) => {
      actions.push([...named]);
      return Promise.resolve([
        {
          actionId: BUILD,
          output: 'build',
          deploymentId: 'd1',
          applicationId: 'a',
          projectId: 'p',
          environmentId: 'e',
        },
        {
          actionId: TASK,
          output: 'release',
          deploymentId: 'd1',
          applicationId: 'a',
          projectId: 'p',
          environmentId: 'e',
        },
      ]);
    },
  } as unknown as MetricsTargets;
  const transaction = {
    runTenant: (_o: string, work: () => Promise<unknown>) => work(),
  } as MetricsTransaction;
  const suspensions = {
    isSuspended: () => Promise.resolve(suspended),
  } as unknown as OrganizationSuspensions;
  const quotas = quotaWorld({ organization: { ...UNLIMITED, logs } });
  const volume = new LogVolume(
    new QuotaLimits(quotas.settings, quotas.store, quotas.transaction),
    quotas.store,
    quotas.transaction,
    quotas.events,
    3_600_000,
  );
  const ingest = new LogsIngest(
    batches,
    targets,
    transaction,
    suspensions,
    volume,
    store,
    sleep === 'real' ? undefined : (ms) => (slept.push(ms), Promise.resolve()),
    limits,
  );
  ingest.onModuleInit();
  return { batches, ingest, asked, actions, slept, volume, quotas };
}

const BUILD = '0190f5a8-7b1c-7e2d-8f3a-0000000000b1';
const TASK = '0190f5a8-7b1c-7e2d-8f3a-0000000000c1';

const batchOf = (
  ...lines: { container: string; line: string; stderr?: boolean; actionId?: string }[]
) =>
  create(LogBatchSchema, {
    seq: 1n,
    entries: lines.map((item) => ({
      container: item.container,
      actionId: item.actionId ?? '',
      stream: item.stderr ? LogStream.STDERR : LogStream.STDOUT,
      time: timestampFromDate(NOW),
      line: item.line,
    })),
  });

describe("the organization's log volume a day (ADR 0037)", () => {
  it('acknowledges and drops the batches past it, which nothing writes or looks up', async () => {
    const written: LogRecord[][] = [];
    const w = world(
      {
        write: (records) => (written.push([...records]), Promise.resolve()),
        query: () => Promise.resolve([]),
      },
      undefined,
      undefined,
      // Two batches of the least charge, 16 KiB each.
      32 * 1024,
    );
    const batch = batchOf({ container: 'sk-web-r1-0', line: 'hello' });
    await w.ingest.record(node, batch, kept, NOW);
    await w.ingest.record(node, batch, kept, NOW);
    expect(written).toHaveLength(2);
    // Resolved, so the agent's acknowledgement goes out, and nothing more is written.
    await expect(w.ingest.record(node, batch, kept, NOW)).resolves.toBeUndefined();
    await expect(w.ingest.record(node, batch, kept, NOW)).resolves.toBeUndefined();
    expect(written).toHaveLength(2);
    expect(w.asked).toHaveLength(2);
    expect(await w.volume.usedToday('o1', NOW)).toBe(32 * 1024);
    expect(w.quotas.published.map((event) => event.type)).toEqual([
      'observability.log_volume_reached',
    ]);
    // Another organization still writes.
    await w.ingest.record({ ...node, organizationId: 'o2' }, batch, kept, NOW);
    expect(written).toHaveLength(3);
  });

  it('counts the volume without a limit and drops nothing', async () => {
    const written: LogRecord[][] = [];
    const w = world({
      write: (records) => (written.push([...records]), Promise.resolve()),
      query: () => Promise.resolve([]),
    });
    // Two lines of 10,000 bytes: 20,000, above the least charge of a batch.
    const line = { container: 'sk-web-r1-0', line: 'x'.repeat(10_000) };
    const batch = batchOf(line, line);
    for (let i = 0; i < 5; i++) await w.ingest.record(node, batch, kept, NOW);
    expect(written).toHaveLength(5);
    expect(await w.volume.usedToday('o1', NOW)).toBe(5 * 20_000);
  });
});

describe('log ingestion (ADR 0029)', () => {
  it('registers only with a store', () => {
    expect(world(null).batches.accepting).toBe(false);
    expect(
      world({ write: () => Promise.resolve(), query: () => Promise.resolve([]) }).batches.accepting,
    ).toBe(true);
  });

  it("acknowledges a suspended organization's batches and keeps none (ADR 0037, section 7)", async () => {
    const written: LogRecord[][] = [];
    const w = world(
      {
        write: (records) => (written.push([...records]), Promise.resolve()),
        query: () => Promise.resolve([]),
      },
      undefined,
      undefined,
      null,
      true,
    );
    await expect(
      w.ingest.record(node, batchOf({ container: 'sk-web-r1-0', line: 'ready' }), kept, NOW),
    ).resolves.toBeUndefined();
    expect(written).toEqual([]);
    expect(w.asked).toEqual([]);
  });

  it("acknowledges a suspended organization's batch even while the store is busy", async () => {
    const written: LogRecord[][] = [];
    const store: LogsStore = {
      write: (records) => (written.push([...records]), Promise.resolve()),
      query: () => Promise.resolve([]),
    };
    const batch = batchOf({ container: 'sk-web-r1-0', line: 'ready' });
    // No write and no wait may start: an active organization's batch is refused and retried.
    const full = { waits: 0, writes: 0 };
    await expect(
      world(store, undefined, full).ingest.record(node, batch, kept, NOW),
    ).rejects.toThrow(LogsBusyError);
    await expect(
      world(store, undefined, full, null, true).ingest.record(node, batch, kept, NOW),
    ).resolves.toBeUndefined();
    expect(written).toEqual([]);
  });

  it('writes the node lines with the allocation labels, and drops the others', async () => {
    const written: LogRecord[][] = [];
    const w = world({
      write: (records) => (written.push([...records]), Promise.resolve()),
      query: () => Promise.resolve([]),
    });
    await w.ingest.record(
      node,
      batchOf(
        { container: 'sk-web-r1-0', line: 'ready' },
        { container: 'sk-web-r1-0', line: 'oops', stderr: true },
        { container: 'sk-other-r1-0', line: 'not mine' },
        { container: '../etc', line: 'malformed' },
      ),
      kept,
      NOW,
    );
    expect(w.asked).toEqual([['sk-web-r1-0', 'sk-other-r1-0']]);
    expect(written).toEqual([
      [
        {
          _time: '2026-11-24T12:00:00.000000000Z',
          _msg: 'ready',
          org: 'o1',
          project: 'p',
          env: 'e',
          app: 'a',
          instance: '2',
          node: 'n1',
          stream: 'stdout',
          line_key: expect.stringMatching(/^\d+$/) as string,
        },
        {
          _time: '2026-11-24T12:00:00.000000000Z',
          _msg: 'oops',
          org: 'o1',
          project: 'p',
          env: 'e',
          app: 'a',
          instance: '2',
          node: 'n1',
          stream: 'stderr',
          line_key: expect.stringMatching(/^\d+$/) as string,
        },
      ],
    ]);
  });

  it("writes a build's and a release task's lines with their deployment, asking only for the actions named (ADR 0032)", async () => {
    const written: LogRecord[][] = [];
    const w = world({
      write: (records) => (written.push([...records]), Promise.resolve()),
      query: () => Promise.resolve([]),
    });
    await w.ingest.record(
      node,
      batchOf(
        { container: '', actionId: BUILD, line: '#1 RUN npm ci' },
        { container: '', actionId: '0190f5a8-7b1c-7e2d-8f3a-0000000000ff', line: 'not given' },
        { container: '', actionId: TASK, line: 'migration failed', stderr: true },
      ),
      kept,
      NOW,
    );
    // No container was named: the allocations are not read.
    expect(w.asked).toEqual([]);
    expect(w.actions).toEqual([[BUILD, '0190f5a8-7b1c-7e2d-8f3a-0000000000ff', TASK]]);
    expect(written).toEqual([
      [
        {
          _time: '2026-11-24T12:00:00.000000000Z',
          _msg: '#1 RUN npm ci',
          org: 'o1',
          project: 'p',
          env: 'e',
          app: 'a',
          instance: 'build',
          node: 'n1',
          stream: 'build',
          line_key: expect.stringMatching(/^\d+$/) as string,
          deployment: 'd1',
        },
        {
          _time: '2026-11-24T12:00:00.000000000Z',
          _msg: 'migration failed',
          org: 'o1',
          project: 'p',
          env: 'e',
          app: 'a',
          instance: 'release',
          node: 'n1',
          stream: 'release',
          line_key: expect.stringMatching(/^\d+$/) as string,
          deployment: 'd1',
        },
      ],
    ]);
  });

  it('charges a node in bytes before any lookup, even for lines it drops', async () => {
    const w = world({ write: () => Promise.resolve(), query: () => Promise.resolve([]) });
    // 8192 characters of two bytes each: 16 KiB, for a container that is not the node's.
    const wide = 'é'.repeat(8192);
    for (let i = 0; i < 300; i++)
      await w.ingest.record(node, batchOf({ container: 'sk-other-r1-0', line: wide }), kept, NOW);
    expect(w.slept.length).toBeGreaterThan(0);
  });

  it('drops an entry whose stream is neither stdout nor stderr', async () => {
    const written: LogRecord[][] = [];
    const w = world({
      write: (records) => (written.push([...records]), Promise.resolve()),
      query: () => Promise.resolve([]),
    });
    const batch = batchOf({ container: 'sk-web-r1-0', line: 'kept' });
    batch.entries.push(
      create(LogEntrySchema, {
        container: 'sk-web-r1-0',
        stream: LogStream.UNSPECIFIED,
        time: timestampFromDate(NOW),
        line: 'no stream',
      }),
    );
    await w.ingest.record(node, batch, kept, NOW);
    expect(written.flat().map((record) => record._msg)).toEqual(['kept']);
  });

  it('makes a node past its rate wait before writing, and fails when the store does', async () => {
    const w = world({ write: () => Promise.resolve(), query: () => Promise.resolve([]) });
    const big = 'x'.repeat(16 * 1024);
    for (let i = 0; i < 300; i++)
      await w.ingest.record(node, batchOf({ container: 'sk-web-r1-0', line: big }), kept, NOW);
    expect(w.slept.length).toBeGreaterThan(0);
    const failing = world({
      write: () => Promise.reject(new Error('down')),
      query: () => Promise.resolve([]),
    });
    await expect(
      failing.batches.deliver(node, batchOf({ container: 'sk-web-r1-0', line: 'x' }), kept),
    ).rejects.toThrow();
  });

  describe('when its stream ends or its node may no longer write (#473)', () => {
    // The quota refills with time: on a machine that stalls, a batch meant to wait would not.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const big = () => batchOf({ container: 'sk-web-r1-0', line: 'x'.repeat(64 * 1024) });
    /** Spends the node's burst, so that the next batch waits. */
    async function spent(w: ReturnType<typeof world>): Promise<void> {
      for (let i = 0; i < LOG_RATE.burstBytes / (64 * 1024); i++)
        await w.ingest.record(node, big(), kept, NOW);
    }

    it('stops waiting for its quota with its stream, timer cleared, and writes nothing', async () => {
      vi.useFakeTimers();
      const written: LogRecord[][] = [];
      const w = world(
        {
          write: (records) => (written.push([...records]), Promise.resolve()),
          query: () => Promise.resolve([]),
        },
        'real',
      );
      await spent(w);
      const writes = written.length;
      const asked = w.asked.length;
      const stream = delivery();
      const waiting = w.ingest.record(node, big(), stream, NOW);
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      stream.end();
      await expect(waiting).rejects.toThrow('stream ended');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(MAX_LOG_WAIT_MS);
      expect(written).toHaveLength(writes);
      expect(w.asked).toHaveLength(asked);
    });

    it('checks the node again after a wait, and writes nothing for one no longer allowed', async () => {
      const written: LogRecord[][] = [];
      const w = world({
        write: (records) => (written.push([...records]), Promise.resolve()),
        query: () => Promise.resolve([]),
      });
      await spent(w);
      const writes = written.length;
      const asked = w.asked.length;
      const revoked = delivery(() => Promise.reject(new Error('revoked')));
      await expect(w.ingest.record(node, big(), revoked, NOW)).rejects.toThrow('revoked');
      expect(w.slept.length).toBeGreaterThan(0);
      expect(written).toHaveLength(writes);
      expect(w.asked).toHaveLength(asked);
    });

    it('refuses at once, charging nothing, a batch that would wait too long', async () => {
      vi.useFakeTimers();
      const w = world({ write: () => Promise.resolve(), query: () => Promise.resolve([]) });
      await spent(w);
      // Waits that do not pass, as from streams replaced one after another: the debt grows to
      // its bound, then batches are refused without waiting.
      let refused = 0;
      for (let i = 0; i < 200; i++)
        await w.ingest.record(node, big(), kept, NOW).catch((error: unknown) => {
          if (error instanceof LogsBusyError) refused++;
          else throw error;
        });
      expect(refused).toBeGreaterThan(0);
      expect(Math.max(...w.slept)).toBeLessThanOrEqual(MAX_LOG_WAIT_MS);
      // Nothing refused was charged: once the debt is paid, a batch passes again.
      vi.advanceTimersByTime(MAX_LOG_WAIT_MS + 1000);
      await w.ingest.record(node, big(), kept, NOW);
    });

    it('bounds the waits of all nodes, and never holds a node within its rate behind them', async () => {
      // Small bounds, the same rule: the defaults are MAX_LOG_WAITS and MAX_LOG_WRITES.
      const waits = 3;
      const w = world(
        { write: () => Promise.resolve(), query: () => Promise.resolve([]) },
        'real',
        { waits, writes: 256 },
      );
      vi.useFakeTimers();
      const spenders = Array.from({ length: waits + 1 }, (_, i) => ({
        ...node,
        nodeId: `n${String(i)}`,
      }));
      const ends: (() => void)[] = [];
      const waiting: Promise<void>[] = [];
      for (const spender of spenders.slice(0, waits)) {
        for (let i = 0; i < LOG_RATE.burstBytes / (64 * 1024); i++)
          await w.ingest.record(spender, big(), kept, NOW);
        const stream = delivery();
        ends.push(() => {
          stream.end();
        });
        waiting.push(w.ingest.record(spender, big(), stream, NOW).catch(() => undefined));
      }
      // Every wait place is taken: one more node past its rate is refused at once, uncharged.
      const last = spenders.at(-1) ?? node;
      for (let i = 0; i < LOG_RATE.burstBytes / (64 * 1024); i++)
        await w.ingest.record(last, big(), kept, NOW);
      await expect(w.ingest.record(last, big(), kept, NOW)).rejects.toBeInstanceOf(LogsBusyError);
      // A node within its rate writes at once.
      await w.ingest.record({ ...node, nodeId: 'fresh' }, big(), kept, NOW);
      for (const end of ends) end();
      await Promise.all(waiting);
      // The refused batch was charged nothing: with the waits gone, it waits only its own share.
      const after = delivery();
      const again = w.ingest.record(last, big(), after, NOW);
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      after.end();
      await expect(again).rejects.toThrow('stream ended');
    });

    it('counts the check after a wait in its place, and starts no lookup once ended during it', async () => {
      const w = world(
        { write: () => Promise.resolve(), query: () => Promise.resolve([]) },
        undefined,
        { waits: 1, writes: 256 },
      );
      const owe = async (who: typeof node) => {
        for (let i = 0; i < LOG_RATE.burstBytes / (64 * 1024); i++)
          await w.ingest.record(who, big(), kept, NOW);
      };
      const first = { ...node, nodeId: 'n1' };
      const second = { ...node, nodeId: 'n2' };
      await owe(first);
      await owe(second);
      // The first batch waited and checks its node, slowly: it still holds the only place.
      let allow: () => void = () => undefined;
      const checking = delivery(() => new Promise<void>((resolve) => (allow = resolve)));
      const asked = w.asked.length;
      const pending = w.ingest.record(first, big(), checking, NOW);
      await vi.waitFor(() => {
        expect(w.slept.length).toBeGreaterThan(0);
      });
      await expect(w.ingest.record(second, big(), kept, NOW)).rejects.toBeInstanceOf(LogsBusyError);
      // Its stream ends during the check: no lookup starts.
      checking.end();
      allow();
      await expect(pending).rejects.toThrow('stream ended');
      expect(w.asked).toHaveLength(asked);
      // The refused batch was given its bytes back: it waits its own share only, 64 KiB at
      // 512 KiB/s, not twice that.
      const slept = w.slept.length;
      await w.ingest.record(second, big(), kept, NOW);
      const waited = w.slept.slice(slept);
      expect(waited).toHaveLength(1);
      expect(waited[0]).toBeGreaterThan(0);
      expect(waited[0]).toBeLessThanOrEqual(125);
    });

    it('bounds the writes of all nodes', async () => {
      const held: (() => void)[] = [];
      let holding = true;
      const writes = 4;
      const w = world(
        {
          write: () =>
            holding ? new Promise<void>((resolve) => held.push(resolve)) : Promise.resolve(),
          query: () => Promise.resolve([]),
        },
        undefined,
        { waits: 1024, writes },
      );
      const line = batchOf({ container: 'sk-web-r1-0', line: 'x' });
      const writing = Array.from({ length: writes }, (_, i) =>
        w.ingest.record({ ...node, nodeId: `n${String(i)}` }, line, kept, NOW),
      );
      await vi.waitFor(() => {
        expect(held).toHaveLength(writes);
      });
      await expect(
        w.ingest.record({ ...node, nodeId: 'n-last' }, line, kept, NOW),
      ).rejects.toBeInstanceOf(LogsBusyError);
      holding = false;
      for (const release of held) release();
      await Promise.all(writing);
      await w.ingest.record({ ...node, nodeId: 'n-last' }, line, kept, NOW);
    });

    it('gives the store its stream, and writes nothing once it ended during the lookup', async () => {
      const signals: (AbortSignal | undefined)[] = [];
      const w = world({
        write: (_records, signal) => (signals.push(signal), Promise.resolve()),
        query: () => Promise.resolve([]),
      });
      const stream = delivery();
      await w.ingest.record(node, batchOf({ container: 'sk-web-r1-0', line: 'a' }), stream, NOW);
      expect(signals).toEqual([stream.signal]);
      const ending = delivery();
      const lookup = w.ingest.record(
        node,
        batchOf({ container: 'sk-web-r1-0', line: 'b' }),
        ending,
        NOW,
      );
      ending.end();
      await expect(lookup).rejects.toThrow('stream ended');
      expect(signals).toHaveLength(1);
    });
  });
});
