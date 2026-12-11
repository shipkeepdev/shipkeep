import { randomUUID } from 'node:crypto';

import { victoriaLogs } from '../../testing/victoria-logs';

import {
  LineKeys,
  distinctLines,
  distinctOutputLines,
  type LogCursor,
  type LogRecord,
  logLineOf,
  logsQuery,
  logTime,
  forwardPage,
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
const keys = new LineKeys();

/** A line as the control plane writes it, its key taken in the order records are made. */
const record = (overrides: Partial<LogRecord>): LogRecord => ({
  line_key: keys.next(Date.now()),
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
 * Issues #602 and #666: a forward read follows the cursor the API gives, reads a burst of lines
 * stamped alike that is larger than a page whole, each line once, and a line written meanwhile at
 * the cursor's very time, against the VictoriaLogs Shipkeep runs.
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
      // The agent's copy reaches the store later: a key of its own.
      record({ ...burst[7], line_key: keys.next(Date.now()) }),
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
    page = PAGE,
  ): Promise<{ lines: L[]; pages: (LogCursor | undefined)[] }> {
    const lines: L[] = [];
    const pages: (LogCursor | undefined)[] = [];
    let cursor: LogCursor | undefined;
    for (let round = 0; round < 10; round++) {
      pages.push(cursor);
      const answer = forwardPage(await store.query(query(cursor), page), page);
      lines.push(...answer.records.map(lineOf).filter((line) => line !== undefined));
      cursor = answer.next;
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
          key: cursor?.key,
        }),
      logLineOf,
    );
    expect(pages).toEqual([
      undefined,
      { from: BURST, key: expect.stringMatching(/^\d+$/) as string },
      { from: BURST, key: expect.stringMatching(/^\d+$/) as string },
    ]);
    // 502 lines stored at that time, the copy among them, in the order they were written; 501
    // once the copy is taken out, as the web client does with the lines it shows.
    expect(lines).toHaveLength(503);
    const distinct = distinctLines(lines);
    expect(distinct.map((line) => line.line)).toEqual([
      ...Array.from({ length: 501 }, (_, i) => `burst ${String(i).padStart(3, '0')}`),
      'after',
    ]);
  });

  /** Waits until `query` finds `count` records: written lines become searchable within a second. */
  async function searchable(query: string, count: number): Promise<void> {
    for (let wait = 0; wait < 100; wait++) {
      if ((await store.query(query, count + 1)).length === count) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error('VictoriaLogs did not make the lines searchable');
  }

  const forward = (applicationId: string, limit: number, cursor?: LogCursor) =>
    logsQuery({
      organizationId: ORG,
      applicationId,
      text: '',
      from,
      fromExact: cursor?.from,
      to,
      limit,
      order: 'oldest',
      key: cursor?.key,
    });

  it("reads a line written at the cursor's very time after the read, whatever its text (#666)", async () => {
    const app = '019d0000-0000-7000-8000-0000000000a3';
    const at = logTime(new Date(NOW - 500_000), 42);
    await store.write(
      ['m first', 'm second', 'm third'].map((_msg) => record({ app, _time: at, _msg })),
    );
    await searchable(forward(app, 10), 3);
    const first = await store.query(forward(app, 2), 2);
    const cursor = forwardPage(first, 2).next;
    expect(first.map((stored) => logLineOf(stored)?.line)).toEqual(['m first', 'm second']);
    // Stamped at the cursor's time, from another server, and first in any order of the text.
    await store.write([record({ app, _time: at, _msg: '0 late', instance: '1' })]);
    await searchable(forward(app, 10), 4);
    const next = await store.query(forward(app, 10, cursor), 10);
    expect(next.map((stored) => logLineOf(stored)?.line)).toEqual(['m third', '0 late']);
  });

  it('reads every line of a time whose lines were stored before keys, across pages (#666)', async () => {
    const app = '019d0000-0000-7000-8000-0000000000a5';
    const at = logTime(new Date(NOW - 300_000), 11);
    const later = logTime(new Date(NOW - 299_000), 0);
    const keyless = (fields: Partial<LogRecord>): Omit<LogRecord, 'line_key'> => {
      const { line_key: _ignored, ...rest } = record({ app, ...fields });
      return rest;
    };
    await store.write([
      keyless({ _time: logTime(new Date(NOW - 301_000), 0), _msg: 'first' }),
      ...['old a', 'old b', 'old c'].map((_msg) => keyless({ _time: at, _msg })),
      record({ app, _time: at, _msg: 'new at that time' }),
      keyless({ _time: later, _msg: 'later' }),
    ] as LogRecord[]);
    await searchable(forward(app, 10), 6);
    // Pages of 3 end inside the time whose lines have no key.
    const { lines } = await readAll((cursor) => forward(app, 3, cursor), logLineOf, 3);
    expect(lines.map((line) => line.line).sort()).toEqual(
      ['first', 'later', 'new at that time', 'old a', 'old b', 'old c'].sort(),
    );
  });

  it('reads a burst past what an offset could skip, each line once (#666)', async () => {
    const app = '019d0000-0000-7000-8000-0000000000a4';
    const at = logTime(new Date(NOW - 400_000), 7);
    const count = 2_500;
    await store.write(
      Array.from({ length: count }, (_, i) =>
        record({
          app,
          _time: at,
          _msg: `line ${String(i).padStart(4, '0')}`,
          instance: String(i % 3),
        }),
      ),
    );
    await searchable(forward(app, count + 10), count);
    const { lines, pages } = await readAll((cursor) => forward(app, 500, cursor), logLineOf, 500);
    expect(pages).toHaveLength(6);
    expect(lines.map((line) => line.line)).toEqual(
      Array.from({ length: count }, (_, i) => `line ${String(i).padStart(4, '0')}`),
    );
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
          key: cursor?.key,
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
