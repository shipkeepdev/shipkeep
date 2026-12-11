import { describe, expect, it } from 'vitest';

import {
  type ActionOutput,
  batchBytes,
  ByteRate,
  distinctLines,
  distinctOutputLines,
  exactTime,
  LOG_BATCH_MIN_BYTES,
  LOG_RETENTION_MS,
  type LogInput,
  logLineOf,
  logRecords,
  logsQuery,
  MAX_LOG_AFTER,
  MAX_LOG_ENTRIES,
  MAX_LOG_LINE_BYTES,
  nextCursor,
  outputLineOf,
  outputLogsQuery,
  validEntries,
} from './logs';
import type { ContainerTarget } from './metrics';

const NOW = new Date('2026-11-24T12:00:00Z');
const entry = (overrides: Partial<LogInput> = {}): LogInput => ({
  container: 'sk-web-r1-0',
  actionId: '',
  stream: 'stdout',
  time: new Date('2026-11-24T11:59:59Z'),
  nanos: 123_456_789,
  line: 'GET / 200',
  truncated: false,
  ...overrides,
});
const target: ContainerTarget = {
  container: 'sk-web-r1-0',
  replica: 1,
  projectId: 'p1',
  environmentId: 'e1',
  applicationId: 'a1',
};
const scope = { organizationId: 'o1', nodeId: 'n1' };

const ACTION = '019d0000-0000-7000-8000-0000000000b1';
const build = {
  actionId: ACTION,
  output: 'build',
  deploymentId: '019d0000-0000-7000-8000-0000000000d1',
  applicationId: 'a1',
  projectId: 'p1',
  environmentId: 'e1',
} as const;
const TASK = '019d0000-0000-7000-8000-0000000000c1';
const task = { ...build, actionId: TASK, output: 'release' } as const;

describe('build output (ADR 0032)', () => {
  it("is a container's line or an action's output, never both nor neither", () => {
    expect(validEntries([entry({ container: '', actionId: ACTION })])).toHaveLength(1);
    for (const bad of [
      entry({ actionId: ACTION }),
      entry({ container: '', actionId: '' }),
      entry({ container: '', actionId: 'not-a-uuid' }),
      entry({ container: '', actionId: `${ACTION}' OR 1=1` }),
      entry({ container: '', actionId: ACTION.toUpperCase() }),
    ])
      expect(validEntries([bad]), JSON.stringify(bad)).toEqual([]);
  });

  it('labels a build line with its deployment, and drops one of a build the node was not given', () => {
    const records = logRecords(
      [
        entry({ container: '', actionId: ACTION, line: '#2 RUN npm ci' }),
        entry({ container: '', actionId: '019d0000-0000-7000-8000-0000000000ff', line: 'forged' }),
        entry({ line: 'served' }),
      ],
      [target],
      scope,
      NOW,
      [build],
    );
    expect(records).toEqual([
      expect.objectContaining({
        _msg: '#2 RUN npm ci',
        org: 'o1',
        project: 'p1',
        env: 'e1',
        app: 'a1',
        instance: 'build',
        node: 'n1',
        stream: 'build',
        deployment: build.deploymentId,
      }),
      expect.objectContaining({ _msg: 'served', instance: '1', stream: 'stdout' }),
    ]);
    expect(records[1]).not.toHaveProperty('deployment');
  });

  it("labels a release task's line with its deployment, apart from the build's (issue #265)", () => {
    const records = logRecords(
      [
        entry({ container: '', actionId: TASK, line: 'Running migrations' }),
        entry({ container: '', actionId: TASK, stream: 'stderr', line: 'relation exists' }),
        entry({ container: '', actionId: ACTION, line: '#2 RUN npm ci' }),
      ],
      [target],
      scope,
      NOW,
      [build, task],
    );
    expect(records).toEqual([
      expect.objectContaining({
        _msg: 'Running migrations',
        app: 'a1',
        instance: 'release',
        stream: 'release',
        deployment: build.deploymentId,
      }),
      expect.objectContaining({ _msg: 'relation exists', instance: 'release', stream: 'release' }),
      expect.objectContaining({ _msg: '#2 RUN npm ci', instance: 'build', stream: 'build' }),
    ]);
    // A container's line never takes an action's labels, even named after one.
    expect(logRecords([entry({ container: TASK })], [target], scope, NOW, [task])).toEqual([]);
  });

  it("never comes back with an application's lines", () => {
    for (const output of ['build', 'release'])
      expect(
        logLineOf({ _time: '2026-11-24T11:59:59.1Z', _msg: 'x', stream: output, instance: output }),
      ).toBeUndefined();
  });
});

describe('log batches (ADR 0029)', () => {
  it('keeps well-formed entries within the bounds', () => {
    expect(validEntries([entry()])).toHaveLength(1);
    for (const bad of [
      entry({ container: '../../x' }),
      entry({ container: 'SK-WEB' }),
      entry({ container: `sk-${'a'.repeat(61)}` }),
      entry({ time: new Date(Number.NaN) }),
      entry({ nanos: 1_000_000_000 }),
      entry({ nanos: 1.5 }),
      entry({ line: 'é'.repeat(MAX_LOG_LINE_BYTES / 2 + 1) }),
    ])
      expect(validEntries([bad])).toEqual([]);
    expect(validEntries(Array.from({ length: MAX_LOG_ENTRIES + 10 }, () => entry()))).toHaveLength(
      MAX_LOG_ENTRIES,
    );
  });

  it('labels lines from the node allocation, never from the agent, and drops the others', () => {
    const records = logRecords(
      [
        entry(),
        entry({ container: 'sk-other-r1-0' }),
        entry({ stream: 'stderr', truncated: true }),
      ],
      [target],
      scope,
      NOW,
    );
    expect(records).toEqual([
      {
        _time: '2026-11-24T11:59:59.123456789Z',
        _msg: 'GET / 200',
        org: 'o1',
        project: 'p1',
        env: 'e1',
        app: 'a1',
        instance: '1',
        node: 'n1',
        stream: 'stdout',
      },
      {
        _time: '2026-11-24T11:59:59.123456789Z',
        _msg: 'GET / 200',
        org: 'o1',
        project: 'p1',
        env: 'e1',
        app: 'a1',
        instance: '1',
        node: 'n1',
        stream: 'stderr',
        truncated: true,
      },
    ]);
    expect(JSON.stringify(records)).not.toContain('sk-web');
  });

  it('replaces a line time too far ahead of the control plane clock', () => {
    const [record] = logRecords(
      [entry({ time: new Date('2030-01-01T00:00:00Z') })],
      [target],
      scope,
      NOW,
    );
    expect(record._time).toBe('2026-11-24T12:00:00.000000000Z');
  });

  it('keeps the time of a line sent again after an outage, and drops one past retention', () => {
    const hourAgo = new Date(NOW.getTime() - 3_600_000);
    const records = logRecords(
      [
        entry({ time: hourAgo }),
        entry({ time: new Date(NOW.getTime() - LOG_RETENTION_MS - 1000), line: 'too old' }),
      ],
      [target],
      scope,
      NOW,
    );
    expect(records.map((record) => [record._time, record._msg])).toEqual([
      ['2026-11-24T11:00:00.123456789Z', 'GET / 200'],
    ]);
  });

  it('charges a batch its lines in UTF-8 bytes, and at least a minimum', () => {
    expect(batchBytes(['é'.repeat(20_000), 'abc'])).toBe(40_003);
    expect(batchBytes([])).toBe(LOG_BATCH_MIN_BYTES);
    expect(batchBytes(['x'])).toBe(LOG_BATCH_MIN_BYTES);
  });

  const always = Number.POSITIVE_INFINITY;

  it('says when a bucket has refilled, so that it can be forgotten', () => {
    const rate = new ByteRate(1000, 4000, 0);
    rate.reserve(4000, always, 0);
    expect(rate.full(1000)).toBe(false);
    expect(rate.full(4000)).toBe(true);
  });

  it('lets a node write its burst at once, then its rate', () => {
    const rate = new ByteRate(1000, 4000, 0);
    expect(rate.reserve(4000, always, 0)).toBe(0);
    expect(rate.reserve(1000, always, 0)).toBe(1000);
    // Two seconds later, one was paid back for the waiting write, one is free.
    expect(rate.reserve(1000, always, 2000)).toBe(0);
    expect(rate.reserve(10_000, always, 2000)).toBe(10_000);
  });

  it('refuses, taking nothing, a write that would wait past its bound (#473)', () => {
    const rate = new ByteRate(1000, 4000, 0);
    expect(rate.reserve(4000, 2000, 0)).toBe(0);
    // Exactly at the bound passes; one byte more is refused, and the debt stays as it was.
    expect(rate.reserve(2000, 2000, 0)).toBe(2000);
    expect(rate.reserve(1, 2000, 0)).toBeUndefined();
    expect(rate.reserve(1000, 2000, 0)).toBeUndefined();
    // The debt is paid back over time, refused writes included in nothing.
    expect(rate.reserve(1000, 2000, 2000)).toBe(1000);
    expect(rate.reserve(1000, 2000, 5000)).toBe(0);
  });

  it('gives back a write the control plane refused, never past the burst', () => {
    const rate = new ByteRate(1000, 4000, 0);
    rate.reserve(4000, always, 0);
    rate.refund(4000);
    expect(rate.reserve(4000, always, 0)).toBe(0);
    rate.refund(4000);
    rate.refund(4000);
    expect(rate.full(0)).toBe(true);
    expect(rate.reserve(5000, always, 0)).toBe(1000);
  });
});

describe('log searches (ADR 0029)', () => {
  const search = {
    organizationId: '019d0000-0000-7000-8000-00000000000a',
    applicationId: '019d0000-0000-7000-8000-0000000000a1',
    text: '',
    from: new Date('2026-11-24T11:00:00Z'),
    to: new Date('2026-11-24T12:00:00Z'),
    limit: 200,
  };

  it('filters on the labels the control plane wrote, newest first', () => {
    expect(logsQuery({ ...search, stream: 'stderr', instance: 2, text: 'timeout' })).toBe(
      '{org="019d0000-0000-7000-8000-00000000000a",app="019d0000-0000-7000-8000-0000000000a1"} ' +
        '_time:[2026-11-24T11:00:00.000Z, 2026-11-24T12:00:00.000Z] -stream:=build -stream:=release stream:=stderr instance:="2" *"timeout"* ' +
        '| sort by (_time desc) | limit 200',
    );
  });

  it('starts at the exact time a live view gives, to the nanosecond, and at nothing else', () => {
    expect(logsQuery({ ...search, fromExact: '2026-11-24T11:00:00.123456789Z' })).toContain(
      '_time:[2026-11-24T11:00:00.123456789Z, 2026-11-24T12:00:00.000Z]',
    );
    for (const fromExact of ['2026-11-24T11:00:00.1234567890Z', '2026-11-24T11:00:00+1:00', 'x'])
      expect(logsQuery({ ...search, fromExact })).toContain('_time:[2026-11-24T11:00:00.000Z,');
  });

  it('moves a time written with an offset to UTC, keeping its nine digits', () => {
    expect(logsQuery({ ...search, fromExact: '2026-11-24T12:00:00.123456789+01:00' })).toContain(
      '_time:[2026-11-24T11:00:00.123456789Z, ',
    );
    expect(exactTime('2026-11-24T00:30:00.5-02:30')).toBe('2026-11-24T03:00:00.5Z');
    expect(exactTime('2026-11-24T11:00:00+01:00')).toBe('2026-11-24T10:00:00Z');
    expect(exactTime('2026-11-24T25:00:00+01:00')).toBeUndefined();
  });

  it('reads forward from a time for a live view, so that nothing between two reads is missed', () => {
    expect(logsQuery({ ...search, order: 'oldest' })).toMatch(
      / \| sort by \(_time, instance, stream, _msg\) limit 200$/,
    );
  });

  it('skips the lines at `from` a forward read already has, in an order that does not change (#602)', () => {
    const fromExact = '2026-11-24T11:00:00.5Z';
    expect(logsQuery({ ...search, order: 'oldest', after: 400, fromExact })).toMatch(
      / \| sort by \(_time, instance, stream, _msg\) offset 400 limit 200$/,
    );
    // `after` counts lines at exactly `from`: read from a rounder time, the next cursor could not
    // add the lines it skipped, so it is refused.
    for (const rounder of [undefined, '2026-11-24T11:00Z', 'x'])
      expect(() =>
        logsQuery({ ...search, order: 'oldest', after: 400, fromExact: rounder }),
      ).toThrow(expect.objectContaining({ code: 'invalid_log_cursor' }));
    expect(logsQuery({ ...search, order: 'oldest', after: 0 })).toMatch(/ limit 200$/);
    // Newest first, nothing is skipped.
    expect(logsQuery({ ...search, after: 400 })).toMatch(
      / \| sort by \(_time desc\) \| limit 200$/,
    );
    for (const after of [-1, 1.5, MAX_LOG_AFTER + 1, Number.NaN])
      expect(() => logsQuery({ ...search, order: 'oldest', after, fromExact })).toThrow(
        expect.objectContaining({ code: 'invalid_log_cursor' }),
      );
  });

  it('keeps the text one quoted substring, whatever it holds', () => {
    for (const [text, phrase] of [
      ['" | delete', '"\\" | delete"'],
      ['a\\" OR app:*', '"a\\\\\\" OR app:*"'],
      ['line\nbreak\u0000', '"line break "'],
      ['} {org="other"}', '"} {org=\\"other\\"}"'],
    ] as const) {
      const query = logsQuery({ ...search, text });
      expect(query).toContain(` *${phrase}* | sort`);
      expect(query.startsWith('{org="019d0000-0000-7000-8000-00000000000a",')).toBe(true);
    }
  });

  it('refuses a scope that is not two identifiers', () => {
    expect(() => logsQuery({ ...search, applicationId: 'x"} OR {app=*' })).toThrow();
  });

  it('reads back only the lines Shipkeep wrote', () => {
    expect(
      logLineOf({
        _time: '2026-11-24T11:30:00.97Z',
        _msg: 'ready',
        stream: 'stdout',
        instance: '1',
      }),
    ).toEqual({
      // VictoriaLogs trims trailing zeros; the API answers nine digits, so times sort as text.
      time: '2026-11-24T11:30:00.970000000Z',
      stream: 'stdout',
      instance: 1,
      line: 'ready',
      truncated: false,
    });
    expect(
      logLineOf({
        _time: '2026-11-24T11:30:00Z',
        _msg: 'cut',
        stream: 'stderr',
        instance: '3',
        truncated: 'true',
      })?.truncated,
    ).toBe(true);
    for (const record of [
      null,
      'x',
      {},
      { _time: '2026-11-24T11:30:00Z', _msg: 'm', stream: 'other', instance: '1' },
      { _time: '2026-11-24T11:30:00Z', _msg: 'm', stream: 'stdout', instance: 'x' },
      { _time: '2026-11-24T11:30:00Z', _msg: 'm', stream: 'stdout', instance: '' },
      { _time: '2026-11-24T11:30:00Z', _msg: 'm', stream: 'stdout', instance: null },
      { _time: '2026-11-24T11:30:00Z', _msg: 'm', stream: 'stdout', instance: '1e2' },
      { _time: 't', _msg: 'm', stream: 'stdout', instance: '1' },
      { _time: '2026-11-24T11:30:00Z', _msg: null, stream: 'stdout', instance: '1' },
      { _time: '2026-11-24T11:30:00Z', _msg: 3, stream: 'stdout', instance: '1' },
    ])
      expect(logLineOf(record)).toBeUndefined();
  });

  it('reads a blank line back blank: VictoriaLogs keeps it without its text', () => {
    expect(
      logLineOf({ _time: '2026-11-24T11:30:00Z', stream: 'stdout', instance: '1' })?.line,
    ).toBe('');
    expect(
      outputLineOf({ _time: '2026-11-24T11:30:00Z', stream: 'build', instance: 'build' }, 'build')
        ?.line,
    ).toBe('');
    expect(
      outputLineOf(
        { _time: '2026-11-24T11:30:00Z', _msg: 7, stream: 'build', instance: 'build' },
        'build',
      ),
    ).toBeUndefined();
  });

  it('shows once a line the agent sent again after an outage', () => {
    const line = {
      time: '2026-11-24T22:20:28.073Z',
      stream: 'stdout' as const,
      instance: 0,
      line: 'GET / 200',
      truncated: false,
    };
    const other = { ...line, stream: 'stderr' as const };
    const later = { ...line, time: '2026-11-24T22:20:29.000Z' };
    expect(distinctLines([later, line, line, other, line])).toEqual([later, line, other]);
  });
});

describe('action output searches (ADR 0032)', () => {
  const search = {
    organizationId: '019d0000-0000-7000-8000-00000000000a',
    applicationId: '019d0000-0000-7000-8000-0000000000a1',
    deploymentId: '019d0000-0000-7000-8000-0000000000d1',
    output: 'build' as const,
    from: new Date('2026-11-24T11:00:00Z'),
    to: new Date('2026-11-24T12:00:00Z'),
    limit: 500,
  };

  it("reads one deployment's build lines, oldest first", () => {
    expect(outputLogsQuery(search)).toBe(
      '{org="019d0000-0000-7000-8000-00000000000a",app="019d0000-0000-7000-8000-0000000000a1",instance="build",stream="build"} ' +
        'deployment:="019d0000-0000-7000-8000-0000000000d1" ' +
        '_time:[2026-11-24T11:00:00.000Z, 2026-11-24T12:00:00.000Z] | sort by (_time, _msg) limit 500',
    );
  });

  it("reads one deployment's release task lines, and those only", () => {
    expect(outputLogsQuery({ ...search, output: 'release' })).toBe(
      '{org="019d0000-0000-7000-8000-00000000000a",app="019d0000-0000-7000-8000-0000000000a1",instance="release",stream="release"} ' +
        'deployment:="019d0000-0000-7000-8000-0000000000d1" ' +
        '_time:[2026-11-24T11:00:00.000Z, 2026-11-24T12:00:00.000Z] | sort by (_time, _msg) limit 500',
    );
  });

  it('skips the lines at `from` the page already has (#602)', () => {
    expect(
      outputLogsQuery({ ...search, after: 3, fromExact: '2026-11-24T11:00:00.000000007Z' }),
    ).toMatch(/ \| sort by \(_time, _msg\) offset 3 limit 500$/);
    // Without its exact time, a cursor is refused: the next one could not count what it skipped.
    expect(() => outputLogsQuery({ ...search, after: 3 })).toThrow(
      expect.objectContaining({ code: 'invalid_log_cursor' }),
    );
  });

  it('starts at the exact time a live view gives, and at nothing else', () => {
    expect(outputLogsQuery({ ...search, fromExact: '2026-11-24T11:00:00.123456789Z' })).toContain(
      '_time:[2026-11-24T11:00:00.123456789Z, ',
    );
    for (const fromExact of ['2026-11-24T11:00:00+01:00] OR *', '2026-11-24T11:00:00Z] OR *', 'x'])
      expect(outputLogsQuery({ ...search, fromExact })).toContain(
        '_time:[2026-11-24T11:00:00.000Z,',
      );
  });

  it('refuses a scope that is not three identifiers', () => {
    for (const field of ['organizationId', 'applicationId', 'deploymentId'])
      expect(() => outputLogsQuery({ ...search, [field]: 'x" OR deployment:*' })).toThrow();
  });

  it('refuses an output that is not a build or a release task', () => {
    for (const output of ['stdout', '0', 'build",stream="stdout', ''])
      expect(() =>
        outputLogsQuery({ ...search, output: output as unknown as ActionOutput }),
      ).toThrow();
  });

  it('reads back only the lines of the output asked for', () => {
    const build = {
      _time: '2026-11-24T11:30:00.97Z',
      _msg: '#5 [2/3] RUN npm ci',
      stream: 'build',
      instance: 'build',
      truncated: 'true',
    };
    expect(outputLineOf(build, 'build')).toEqual({
      time: '2026-11-24T11:30:00.970000000Z',
      line: '#5 [2/3] RUN npm ci',
      truncated: true,
    });
    expect(outputLineOf(build, 'release')).toBeUndefined();
    const release = {
      ...build,
      _msg: 'migration 0042 applied',
      stream: 'release',
      instance: 'release',
    };
    expect(outputLineOf(release, 'release')).toEqual({
      time: '2026-11-24T11:30:00.970000000Z',
      line: 'migration 0042 applied',
      truncated: true,
    });
    expect(outputLineOf(release, 'build')).toBeUndefined();
    for (const record of [
      null,
      'line',
      { _time: '2026-11-24T11:30:00Z', _msg: 'x', stream: 'stdout', instance: 'build' },
      { _time: '2026-11-24T11:30:00Z', _msg: 'x', stream: 'build', instance: '0' },
      { _time: '2026-11-24T11:30:00Z', _msg: 'x', stream: 'release', instance: 'build' },
      { _time: 'yesterday', _msg: 'x', stream: 'build', instance: 'build' },
      { _time: '2026-11-24T11:30:00Z', _msg: 7, stream: 'build', instance: 'build' },
    ])
      expect(outputLineOf(record, 'build')).toBeUndefined();
  });

  it('shows once a line the agent sent again, and keeps two equal lines of different times', () => {
    const line = (time: string, text: string) => ({ time, line: text, truncated: false });
    expect(
      distinctOutputLines([
        line('2026-11-24T11:30:00.000000001Z', 'step'),
        line('2026-11-24T11:30:00.000000001Z', 'step'),
        line('2026-11-24T11:30:00.000000002Z', 'step'),
      ]),
    ).toEqual([
      line('2026-11-24T11:30:00.000000001Z', 'step'),
      line('2026-11-24T11:30:00.000000002Z', 'step'),
    ]);
  });
});

describe('where a forward read goes on (#602)', () => {
  const at = (fraction: string) => ({ _time: `2026-11-24T11:00:00${fraction}Z`, _msg: 'x' });

  it('says nothing when the page was not full: the reader has every line there is', () => {
    expect(nextCursor([at('.1'), at('.2')], 3, undefined, undefined)).toBeUndefined();
  });

  it("goes on at the last line's time, past the lines at it the page holds", () => {
    // VictoriaLogs trims trailing zeros: the cursor carries nine digits, as lines do.
    expect(nextCursor([at('.1'), at('.2'), at('.2')], 3, undefined, undefined)).toEqual({
      from: '2026-11-24T11:00:00.200000000Z',
      after: 2,
    });
    expect(nextCursor([at(''), at(''), at('')], 3, '2026-11-24T10:00:00Z', 7)).toEqual({
      from: '2026-11-24T11:00:00.000000000Z',
      after: 3,
    });
  });

  it('adds the lines it skipped when the page still ends at the time it started from', () => {
    // A burst of lines stamped alike, larger than a page: each read moves past one page of it.
    for (const from of ['2026-11-24T11:00:00.5Z', '2026-11-24T12:00:00.500000000+01:00'])
      expect(nextCursor([at('.5'), at('.5')], 2, from, 400)).toEqual({
        from: '2026-11-24T11:00:00.500000000Z',
        after: 402,
      });
  });

  it('moves a nanosecond past a time that holds more lines than a read may skip', () => {
    // Read again from the burst's start, the live view would never reach the lines after it.
    expect(
      nextCursor([at('.5'), at('.5')], 2, '2026-11-24T11:00:00.5Z', MAX_LOG_AFTER - 1),
    ).toEqual({ from: '2026-11-24T11:00:00.500000001Z', after: 0 });
    expect(
      nextCursor(
        [at('.999999999'), at('.999999999')],
        2,
        '2026-11-24T11:00:00.999999999Z',
        MAX_LOG_AFTER,
      ),
    ).toEqual({ from: '2026-11-24T11:00:01.000000000Z', after: 0 });
    expect(
      nextCursor([at('.5'), at('.5')], 2, '2026-11-24T11:00:00.5Z', MAX_LOG_AFTER - 2),
    ).toEqual({ from: '2026-11-24T11:00:00.500000000Z', after: MAX_LOG_AFTER });
  });

  it('says nothing when the last record carries no time it can read', () => {
    expect(nextCursor([at('.1'), { _msg: 'x' }], 2, undefined, undefined)).toBeUndefined();
  });
});
