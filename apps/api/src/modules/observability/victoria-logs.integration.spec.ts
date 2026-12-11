import { randomUUID } from 'node:crypto';

import { victoriaLogs } from '../../testing/victoria-logs';

import {
  distinctLines,
  distinctOutputLines,
  type LogCursor,
  type LogRecord,
  logLineOf,
  logsQuery,
  logTime,
  nextCursor,
  outputLineOf,
  outputLogsQuery,
} from './domain/logs';
import { VictoriaLogsStore } from './infrastructure/victoria-logs.store';

// An organization of its own on each run: a store given by VICTORIALOGS_TEST_URL may hold others.
const ORG = randomUUID();
const APP = '019d0000-0000-7000-8000-0000000000a1';
const DEPLOYMENT = '019d0000-0000-7000-8000-0000000000d1';
// Ten minutes ago: the store keeps a day, and refuses lines older than that.
const NOW = Date.now();
const BURST = logTime(new Date(NOW - 600_000), 123_456_789);
const AFTER = logTime(new Date(NOW - 599_000), 0);
const PAGE = 200;

const record = (overrides: Partial<LogRecord>): LogRecord => ({
  _time: BURST,
  _msg: 'line',
  org: ORG,
  project: '019d0000-0000-7000-8000-0000000000b1',
  env: '019d0000-0000-7000-8000-0000000000c1',
  app: APP,
  instance: '0',
  node: '019d0000-0000-7000-8000-0000000000e1',
  stream: 'stdout',
  ...overrides,
});

/**
 * Issue #602: a forward read follows the cursor the API gives, and reads a burst of lines stamped
 * alike that is larger than a page whole, each line once, against the VictoriaLogs Shipkeep runs.
 */
describe('reading forward through VictoriaLogs', () => {
  let stop: () => Promise<void> = () => Promise.resolve();
  let store: VictoriaLogsStore;
  const from = new Date(NOW - 3_600_000);
  const to = new Date(NOW + 60_000);

  beforeAll(async () => {
    const started = await victoriaLogs();
    stop = started.stop;
    store = new VictoriaLogsStore(started.url);
    // 501 lines of one nanosecond over two replicas and both streams, one of them sent twice as an
    // agent does after an outage, then one line later.
    const burst = Array.from({ length: 501 }, (_, i) =>
      record({
        _msg: `burst ${String(i).padStart(3, '0')}`,
        instance: String(i % 2),
        stream: i % 3 === 0 ? 'stderr' : 'stdout',
      }),
    );
    const build = Array.from({ length: 501 }, (_, i) =>
      record({
        _msg: `step ${String(i).padStart(3, '0')}`,
        instance: 'build',
        stream: 'build',
        deployment: DEPLOYMENT,
      }),
    );
    await store.write([
      ...burst,
      burst[7] ?? record({}),
      record({ _time: AFTER, _msg: 'after' }),
      ...build,
      record({
        _time: AFTER,
        _msg: 'built',
        instance: 'build',
        stream: 'build',
        deployment: DEPLOYMENT,
      }),
    ]);
    // Written lines become searchable within a second or so.
    const all = `{org="${ORG}"} _time:[${from.toISOString()}, ${to.toISOString()}] | stats count() n`;
    for (let wait = 0; wait < 100; wait++) {
      const [count] = await store.query(all, 1);
      if ((count as { n?: string } | undefined)?.n === '1005') return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('VictoriaLogs did not make the lines searchable');
  });
  afterAll(() => stop());

  /** Reads pages from `start` while the answer gives a cursor, as the web client does. */
  async function readAll<L>(
    query: (cursor: LogCursor | undefined) => string,
    lineOf: (record: unknown) => L | undefined,
  ): Promise<{ lines: L[]; pages: (LogCursor | undefined)[] }> {
    const lines: L[] = [];
    const pages: (LogCursor | undefined)[] = [];
    let cursor: LogCursor | undefined;
    for (let round = 0; round < 10; round++) {
      pages.push(cursor);
      const records = await store.query(query(cursor), PAGE);
      lines.push(...records.map(lineOf).filter((line) => line !== undefined));
      cursor = nextCursor(records, PAGE, cursor?.from ?? from.toISOString(), cursor?.after);
      if (!cursor) return { lines, pages };
    }
    throw new Error('the read did not end');
  }

  it("reads an application's burst whole, each line once, then the line after it", async () => {
    const { lines, pages } = await readAll(
      (cursor) =>
        logsQuery({
          organizationId: ORG,
          applicationId: APP,
          text: '',
          from,
          fromExact: cursor?.from,
          to,
          limit: PAGE,
          order: 'oldest',
          after: cursor?.after,
        }),
      logLineOf,
    );
    expect(pages).toEqual([undefined, { from: BURST, after: 200 }, { from: BURST, after: 400 }]);
    // 502 lines stored at that time, the repeat among them; 501 once repeats are taken out.
    expect(lines).toHaveLength(503);
    const distinct = distinctLines(lines);
    expect(distinct).toHaveLength(502);
    expect(new Set(distinct.map((line) => line.line)).size).toBe(502);
    expect(distinct.at(-1)?.line).toBe('after');
  });

  it('keeps a blank line blank, in its place', async () => {
    const at = (nanos: number) => logTime(new Date(NOW - 300_000), nanos);
    const app = '019d0000-0000-7000-8000-0000000000a2';
    await store.write([
      record({ app, _time: at(1), _msg: 'before' }),
      record({ app, _time: at(2), _msg: '' }),
      record({ app, _time: at(3), _msg: 'after' }),
    ]);
    const query = logsQuery({
      organizationId: ORG,
      applicationId: app,
      text: '',
      from,
      to,
      limit: 10,
      order: 'oldest',
    });
    let records: unknown[] = [];
    for (let wait = 0; wait < 100 && records.length < 3; wait++) {
      records = await store.query(query, 10);
      if (records.length < 3) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(records.map((stored) => logLineOf(stored)?.line)).toEqual(['before', '', 'after']);
  });

  it("reads a build's burst whole, each line once, then the line after it", async () => {
    const { lines, pages } = await readAll(
      (cursor) =>
        outputLogsQuery({
          organizationId: ORG,
          applicationId: APP,
          deploymentId: DEPLOYMENT,
          output: 'build',
          from,
          fromExact: cursor?.from,
          to,
          limit: PAGE,
          after: cursor?.after,
        }),
      (record) => outputLineOf(record, 'build'),
    );
    expect(pages).toHaveLength(3);
    const distinct = distinctOutputLines(lines);
    expect(distinct).toHaveLength(502);
    expect(distinct.map((line) => line.line)).toEqual([
      ...Array.from({ length: 501 }, (_, i) => `step ${String(i).padStart(3, '0')}`),
      'built',
    ]);
  });
});
