import { describe, expect, it } from 'vitest';

import type { OutputLine, LogLine } from './delivery-api';
import {
  leveled,
  lineKey,
  MAX_OUTPUT_LINES,
  MAX_LINES,
  mergeOutputLines,
  mergeLines,
  overlapFrom,
  readForward,
  type ForwardCursor,
} from './logs-view';

const line = (time: string, text: string, instance = 1): LogLine => ({
  time,
  stream: 'stdout',
  instance,
  line: text,
  truncated: false,
});

describe('the logs view', () => {
  it('puts fresh lines on top, newest first, without the ones it has already', () => {
    const known = [line('2026-11-24T12:00:02Z', 'b'), line('2026-11-24T12:00:01Z', 'a')];
    // Asking again from the newest time brings it back.
    const fresh = [line('2026-11-24T12:00:03Z', 'c'), line('2026-11-24T12:00:02Z', 'b')];
    expect(mergeLines(known, fresh).map((l) => l.line)).toEqual(['c', 'b', 'a']);
  });

  it('tells apart lines of the same time from two replicas', () => {
    const a = line('2026-11-24T12:00:00Z', 'ready', 1);
    const b = line('2026-11-24T12:00:00Z', 'ready', 2);
    expect(lineKey(a)).not.toBe(lineKey(b));
    expect(mergeLines([a], [b])).toHaveLength(2);
  });

  it('keeps the newest lines only', () => {
    const many = Array.from({ length: MAX_LINES + 50 }, (_, i) =>
      line(new Date(Date.UTC(2026, 10, 24, 12, 0, i)).toISOString(), String(i)),
    );
    const merged = mergeLines([], many);
    expect(merged).toHaveLength(MAX_LINES);
    expect(merged[0]?.line).toBe(String(MAX_LINES + 49));
  });
});

describe('reading a live view forward', () => {
  const at = (i: number) => `2026-11-25T12:00:${String(i).padStart(2, '0')}.000000000Z`;
  const line = (i: number) => ({
    time: at(i),
    stream: 'stdout' as const,
    instance: 0,
    line: `l${String(i)}`,
    truncated: false,
  });

  /**
   * The server's side of a forward read (#602, #666): the lines after (`from`, `key`), oldest
   * first, each keyed by its place in `all`, and where the next page goes on when this one is full.
   */
  const server =
    (all: readonly ReturnType<typeof line>[], limit: number, asked: ForwardCursor[] = []) =>
    (at: ForwardCursor) => {
      asked.push(at);
      const keyed = all.map((l, key) => ({ l, key }));
      const after = keyed.filter(
        ({ l, key }) =>
          l.time > at.from ||
          (l.time === at.from && (at.key === undefined || key > Number(at.key))),
      );
      const page = after.slice(0, limit);
      const lines = page.map(({ l }) => l);
      const last = page.at(-1);
      if (lines.length < limit || !last) return Promise.resolve({ lines });
      return Promise.resolve({ lines, next: { from: last.l.time, key: String(last.key) } });
    };

  it('reads page after page while the server says more follow, from where it says', async () => {
    const asked: ForwardCursor[] = [];
    const all = [1, 2, 3, 4, 5, 6, 7].map((i) => line(i));
    const { lines, resume } = await readForward(server(all, 3, asked), { from: at(1) });
    expect(asked).toEqual([{ from: at(1) }, { from: at(3), key: '2' }, { from: at(6), key: '5' }]);
    // Each line once: the server goes on after the last line read.
    expect(lines.map((l) => l.line)).toEqual(['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7']);
    // It reached the end: the next read starts from the newest line again.
    expect(resume).toBeUndefined();
  });

  it('reads a burst of lines stamped alike that is larger than a page, each line once', async () => {
    // 501 lines of one nanosecond, then one more: pages of 200 used to stop at the first.
    const burst = Array.from({ length: 501 }, (_, i) => ({ ...line(1), line: `b${String(i)}` }));
    const all = [...burst, line(2)];
    const asked: ForwardCursor[] = [];
    const { lines, resume } = await readForward(server(all, 200, asked), { from: at(1) });
    expect(asked).toEqual([
      { from: at(1) },
      { from: at(1), key: '199' },
      { from: at(1), key: '399' },
    ]);
    expect(lines).toHaveLength(502);
    expect(new Set(lines.map((l) => l.line)).size).toBe(502);
    expect(lines.at(-1)?.line).toBe('l2');
    expect(resume).toBeUndefined();
  });

  it('stops after its rounds, and when the server gives a cursor that does not move', async () => {
    const all = Array.from({ length: 30 }, (_, i) => line(i + 1));
    let calls = 0;
    const counted = server(all, 2);
    const stopped = await readForward(
      (at) => {
        calls++;
        return counted(at);
      },
      { from: at(0) },
      3,
    );
    expect(calls).toBe(3);
    // Out of rounds on a full page: the next read goes on from where the server said, not from
    // the start again, so more lines than its rounds can hold are read in the end.
    expect(stopped.resume).toEqual({ from: at(6), key: '5' });
    calls = 0;
    const still = await readForward(
      () => {
        calls++;
        return Promise.resolve({ lines: [line(5), line(5)], next: { from: at(5), key: '2' } });
      },
      { from: at(5), key: '2' },
    );
    expect(calls).toBe(1);
    expect(still.resume).toBeUndefined();
  });
});

describe('where a live read starts', () => {
  it('starts a little before the newest line, so a line another server sent late still shows', () => {
    expect(overlapFrom('2026-11-25T12:00:05.123456789Z')).toBe('2026-11-25T12:00:02.123Z');
  });
});

describe("a build's output (ADR 0032)", () => {
  const built = (nanos: number, text: string): OutputLine => ({
    time: `2026-11-25T12:00:00.${String(nanos).padStart(9, '0')}Z`,
    line: text,
    truncated: false,
  });

  it('keeps the lines oldest first, a line read again once, and equal lines of two times', () => {
    const known = [built(1, 'a'), built(3, 'c')];
    expect(mergeOutputLines(known, [built(3, 'c'), built(2, 'b'), built(4, 'c')])).toEqual({
      lines: [built(1, 'a'), built(2, 'b'), built(3, 'c'), built(4, 'c')],
      dropped: 0,
    });
  });

  it('drops the oldest lines past the bound, and says how many', () => {
    const known = Array.from({ length: MAX_OUTPUT_LINES }, (_, index) => built(index, 'x'));
    const merged = mergeOutputLines(known, [
      built(MAX_OUTPUT_LINES, 'y'),
      built(MAX_OUTPUT_LINES + 1, 'z'),
    ]);
    expect(merged.dropped).toBe(2);
    expect(merged.lines).toHaveLength(MAX_OUTPUT_LINES);
    expect(merged.lines[0]).toEqual(built(2, 'x'));
    expect(merged.lines.at(-1)).toEqual(built(MAX_OUTPUT_LINES + 1, 'z'));
  });
});

describe('the level of a line of a database (ADR 0038)', () => {
  const at = '2026-12-19 14:03:21.123 UTC [27] ';

  it('is read from the line, whose time is already shown, and says how it looks', () => {
    for (const [line, level, tone] of [
      ['LOG:  checkpoint starting: time', 'LOG', 'plain'],
      ['NOTICE:  table "x" does not exist, skipping', 'NOTICE', 'plain'],
      ['STATEMENT:  SELECT 1/0', 'STATEMENT', 'plain'],
      ['WARNING:  there is already a transaction in progress', 'WARNING', 'warn'],
      ['ERROR:  division by zero', 'ERROR', 'bad'],
      ['FATAL:  password authentication failed for user "app"', 'FATAL', 'bad'],
      ['PANIC:  could not write to file: No space left on device', 'PANIC', 'bad'],
    ] as const) {
      const text = line.slice(line.indexOf(':') + 1).trim();
      expect(leveled(at + line)).toEqual({ level, tone, text });
      expect(leveled(line)).toEqual({ level, tone, text });
    }
  });

  it('is read from the lines of MySQL and MariaDB too, and of their images', () => {
    for (const [line, level, tone, text] of [
      [
        '2026-12-19T16:05:23.283247Z 0 [Warning] [MY-010068] [Server] CA certificate ca.pem is self signed.',
        'WARNING',
        'warn',
        '[MY-010068] [Server] CA certificate ca.pem is self signed.',
      ],
      [
        "2026-12-19T16:05:23.324551Z 0 [System] [MY-010931] [Server] /usr/sbin/mysqld: ready for connections. Version: '8.4.13'",
        'SYSTEM',
        'plain',
        "[MY-010931] [Server] /usr/sbin/mysqld: ready for connections. Version: '8.4.13'",
      ],
      [
        '2026-12-19T16:05:23.283247Z 12 [ERROR] [MY-012639] [InnoDB] Write to file ./app/t.ibd failed',
        'ERROR',
        'bad',
        '[MY-012639] [InnoDB] Write to file ./app/t.ibd failed',
      ],
      [
        "2026-12-19 16:06:37 7 [Warning] Access denied for user 'app'@'192.168.64.5' (using password: YES)",
        'WARNING',
        'warn',
        "Access denied for user 'app'@'192.168.64.5' (using password: YES)",
      ],
      [
        '2026-12-19  8:06:11 0 [Note] mariadbd: ready for connections.',
        'NOTE',
        'plain',
        'mariadbd: ready for connections.',
      ],
      [
        '2026-12-19 16:05:59+00:00 [Note] [Entrypoint]: Initializing database files',
        'NOTE',
        'plain',
        '[Entrypoint]: Initializing database files',
      ],
      [
        '7:M 19 Dec 2026 19:59:29.249 * Ready to accept connections tcp',
        'NOTICE',
        'plain',
        'Ready to accept connections tcp',
      ],
      [
        '7:C 19 Dec 2026 19:59:29.163 # WARNING Memory overcommit must be enabled!',
        'WARNING',
        'warn',
        'WARNING Memory overcommit must be enabled!',
      ],
      ['184:C 9 Dec 2026 09:09:29.163 . a detail', 'DEBUG', 'plain', 'a detail'],
    ] as const)
      expect(leveled(line)).toEqual({ level, tone, text });
  });

  it('is nothing on a line without one, which stays whole', () => {
    for (const line of [
      '',
      'PostgreSQL Database directory appears to contain a database; Skipping initialization',
      "\tFROM orders WHERE note = 'ERROR:  not one'",
      'an application wrote FATAL: here',
      'ERRORS: 3',
      '[ERROR] an application wrote this',
      '2026-12-19 16:06:11 0 [Debug] mariadbd: not a level',
      '7:M 19 Dec 2026 19:59:29.249 ! not one of Redis',
      '# a title an application wrote',
      '{"level":"info","msg":"an application wrote this"}',
      '{"t":{"$date":"2026-12-20T00:10:11.123+00:00"},"s":"I",  "c":"NETWORK",  "id":22943,"ctx":"lis',
      '{"t":{"$date":"2026-12-20T00:10:11.123+00:00"},"s":"X","c":"NETWORK","msg":"no level of it"}',
      `${at}nothing known: 3`,
      `${'2026-'.repeat(4000)}LOG: x`,
    ])
      expect(leveled(line)).toEqual({ level: null, tone: 'plain', text: line });
  });

  it('reads what MongoDB writes as JSON', () => {
    const line = (rest: string) => `{"t":{"$date":"2026-12-20T00:10:11.123+00:00"},${rest}}`;
    expect(
      leveled(
        line(
          '"s":"W",  "c":"CONTROL",  "id":22120,   "ctx":"initandlisten","msg":"Access control is off","attr":{"n":1},"tags":["startupWarnings"]',
        ),
      ),
    ).toEqual({ level: 'WARNING', tone: 'warn', text: 'CONTROL: Access control is off {"n":1}' });
    expect(
      ['I', 'E', 'F', 'D2'].map(
        (s) => leveled(line(`"s":"${s}","c":"REPL","id":1,"ctx":"x","msg":"said"`)).level,
      ),
    ).toEqual(['INFO', 'ERROR', 'FATAL', 'DEBUG']);
  });
});
