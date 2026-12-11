import { InvalidInputError } from '@shipkeep/domain';

import type { ContainerTarget } from './metrics';

/** Bounds of a batch (ADR 0029). Entries past them, or malformed, are dropped. */
export const MAX_LOG_ENTRIES = 256;
export const MAX_LOG_LINE_BYTES = 16 * 1024;
/** A line time further than this ahead of the control plane's clock is replaced by it. */
export const MAX_LOG_SKEW_MS = 5 * 60_000;
/**
 * VictoriaLogs keeps 30 days (`-retentionPeriod=30d`) and refuses older lines. A line sent again
 * after an outage keeps its own time; one older than this is dropped here instead.
 */
export const LOG_RETENTION_MS = 30 * 24 * 3_600_000;
/** What one node may write: 512 KiB per second, with bursts up to 4 MiB. */
export const LOG_RATE = { bytesPerSecond: 512 * 1024, burstBytes: 4 * 1024 * 1024 } as const;
/**
 * The longest a batch waits for its node's quota: one that would wait longer is refused at once,
 * charged nothing, so the debt a node can build, its streams replaced or not, stays bounded.
 */
export const MAX_LOG_WAIT_MS = 10_000;
/**
 * Batches the control plane holds while they wait for their node's quota, of all nodes: at most
 * 64 KiB each. A node within its rate never waits, so it never needs one of these places.
 */
export const MAX_LOG_WAITS = 1024;
/** Batches the control plane looks up and writes at once, of all nodes. */
export const MAX_LOG_WRITES = 256;
/** The least a batch costs, so that a flood of small or empty batches is held back too. */
export const LOG_BATCH_MIN_BYTES = 16 * 1024;

const CONTAINER = /^(?:[a-f0-9]{64}|sk-[a-z0-9-]{1,60})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface LogInput {
  /** Empty for an action's output. */
  readonly container: string;
  /** The action whose output this is, a build's or a release task's; empty for a container's line. */
  readonly actionId: string;
  readonly stream: 'stdout' | 'stderr';
  readonly time: Date;
  /** The nanoseconds within its second, as Docker stamped it: a resent line has the same. */
  readonly nanos: number;
  readonly line: string;
  readonly truncated: boolean;
}

/** One line as VictoriaLogs stores it: its time, its text and labels the control plane sets. */
export interface LogRecord {
  readonly _time: string;
  readonly _msg: string;
  readonly org: string;
  readonly project: string;
  readonly env: string;
  readonly app: string;
  /** The replica, or `build` or `release` for an action's output. */
  readonly instance: string;
  readonly node: string;
  readonly stream: 'stdout' | 'stderr' | ActionOutput;
  /** The deployment an action's output belongs to (ADR 0032). */
  readonly deployment?: string;
  readonly truncated?: true;
}

/** The output of a deployment's action: its build's, or its release task's. */
export const ACTION_OUTPUTS = ['build', 'release'] as const;
export type ActionOutput = (typeof ACTION_OUTPUTS)[number];

/**
 * A build or release task action the control plane queued on a node, and its deployment (ADR
 * 0032).
 */
export interface ActionTarget {
  readonly actionId: string;
  readonly output: ActionOutput;
  readonly deploymentId: string;
  readonly applicationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

/** The well-formed entries of a batch, within its bounds. */
export function validEntries(entries: readonly LogInput[]): LogInput[] {
  return entries.slice(0, MAX_LOG_ENTRIES).filter(
    (entry) =>
      // A container's line, or an action's output, never both.
      (entry.actionId === ''
        ? CONTAINER.test(entry.container)
        : entry.container === '' && UUID.test(entry.actionId)) &&
      Number.isFinite(entry.time.getTime()) &&
      Number.isInteger(entry.nanos) &&
      entry.nanos >= 0 &&
      entry.nanos < 1_000_000_000 &&
      utf8.encode(entry.line).length <= MAX_LOG_LINE_BYTES,
  );
}

/**
 * The records of entries whose container is one of the node's placed allocations, labelled from
 * that allocation, and of entries whose action is a build or a release task the control plane
 * queued on that node, labelled with its deployment and, as `instance` and `stream`, `build` or
 * `release` (ADR 0032): an agent can write lines for its own workloads and actions only, and none
 * of its names becomes a label. Other entries, or past retention, are dropped.
 */
export function logRecords(
  entries: readonly LogInput[],
  targets: readonly ContainerTarget[],
  scope: { organizationId: string; nodeId: string },
  now: Date,
  actions: readonly ActionTarget[] = [],
): LogRecord[] {
  const byName = new Map(targets.map((target) => [target.container, target]));
  const byAction = new Map(actions.map((action) => [action.actionId, action]));
  const records: LogRecord[] = [];
  for (const entry of entries) {
    const target = entry.actionId === '' ? byName.get(entry.container) : undefined;
    const action = entry.actionId === '' ? undefined : byAction.get(entry.actionId);
    // A replica's line keeps its stream; an action's output is labelled with what it is.
    const owner = target
      ? { labels: target, instance: String(target.replica), stream: entry.stream }
      : action && { labels: action, instance: action.output, stream: action.output };
    if (!owner) continue;
    const age = now.getTime() - entry.time.getTime();
    if (age > LOG_RETENTION_MS) continue;
    records.push({
      _time:
        age < -MAX_LOG_SKEW_MS
          ? logTime(now, now.getUTCMilliseconds() * 1_000_000)
          : logTime(entry.time, entry.nanos),
      _msg: entry.line,
      org: scope.organizationId,
      project: owner.labels.projectId,
      env: owner.labels.environmentId,
      app: owner.labels.applicationId,
      instance: owner.instance,
      node: scope.nodeId,
      stream: owner.stream,
      ...(action ? { deployment: action.deploymentId } : {}),
      ...(entry.truncated ? { truncated: true as const } : {}),
    });
  }
  return records;
}

const utf8 = new TextEncoder();

/**
 * What a batch costs against its node's rate: its lines in UTF-8 bytes, whether they are kept or
 * not, and at least LOG_BATCH_MIN_BYTES.
 */
export function batchBytes(lines: readonly string[]): number {
  const bytes = lines.reduce((sum, line) => sum + utf8.encode(line).length, 0);
  return Math.max(LOG_BATCH_MIN_BYTES, bytes);
}

/** A token bucket in bytes: how long a write of `bytes` must wait, and takes them. */
export class ByteRate {
  private tokens: number;
  private at: number;

  constructor(
    private readonly rate = LOG_RATE.bytesPerSecond,
    private readonly burst = LOG_RATE.burstBytes,
    now = Date.now(),
  ) {
    this.tokens = burst;
    this.at = now;
  }

  /**
   * Milliseconds to wait before writing `bytes`, which the bucket then counts as taken; undefined,
   * taking nothing, when the wait would be longer than `maxWaitMs`. A write taken stays taken,
   * even when its stream ends before it is written: reconnecting never gives a node its bytes back.
   */
  reserve(bytes: number, maxWaitMs: number, now = Date.now()): number | undefined {
    const tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate) - bytes;
    const waitMs = tokens >= 0 ? 0 : Math.ceil((-tokens / this.rate) * 1000);
    if (waitMs > maxWaitMs) return undefined;
    this.tokens = tokens;
    this.at = now;
    return waitMs;
  }

  /** Gives back the bytes of a write the control plane refused after taking them. */
  refund(bytes: number): void {
    this.tokens += bytes;
  }

  /** True once the bucket has refilled: forgetting it then changes nothing. */
  full(now = Date.now()): boolean {
    return this.tokens + ((now - this.at) / 1000) * this.rate >= this.burst;
  }
}

/** At most this many lines answer one search. */
export const MAX_LOG_RESULTS = 500;
/** The longest search text. */
export const MAX_LOG_TEXT = 256;
/**
 * The most lines at one time a forward read skips (#602): a burst of lines stamped alike. The
 * store sorts and holds `after` lines plus a page to answer one read, whatever is at `from`, so
 * this bounds that work: 2,500 lines of at most 16 KiB. A keyset cursor (#666) would need no bound.
 */
export const MAX_LOG_AFTER = 2_000;

/**
 * The order of a forward read (#602): by time, then by what the lines carry, so that lines stamped
 * alike come back in the same order every time and `after` skips the same ones.
 */
const FORWARD_ORDER = '_time, instance, stream, _msg';

/**
 * The sort pipe of a forward read: its order, the lines at `from` already read skipped. `after`
 * counts lines at exactly `from`, so it needs `from` to the nanosecond (`exactTime`): read from a
 * rounder time, the next cursor could not add the lines it skipped, and the reader would get them
 * again.
 */
function forwardSort(
  order: string,
  after: number | undefined,
  fromExact: string | undefined,
  limit: number,
): string {
  if (after !== undefined && (!Number.isInteger(after) || after < 0 || after > MAX_LOG_AFTER))
    throw new InvalidInputError(
      'invalid_log_cursor',
      `after is a whole number from 0 to ${String(MAX_LOG_AFTER)}.`,
    );
  if (after && exactTime(fromExact) === undefined)
    throw new InvalidInputError(
      'invalid_log_cursor',
      'after counts lines at exactly from: give from as the cursor gave it, with seconds and its offset.',
    );
  const skip = after ? ` offset ${String(after)}` : '';
  return `| sort by (${order})${skip} limit ${String(limit)}`;
}

export interface LogSearch {
  readonly organizationId: string;
  readonly applicationId: string;
  /** Text the lines contain, matched as a case-sensitive substring; empty for every line. */
  readonly text: string;
  readonly stream?: 'stdout' | 'stderr' | undefined;
  readonly instance?: number | undefined;
  readonly from: Date;
  /**
   * `from` as the client wrote it, with up to nine digits of fraction: a live view reads forward
   * from a line's exact time, which a Date would cut to the millisecond.
   */
  readonly fromExact?: string | undefined;
  readonly to: Date;
  readonly limit: number;
  /** `newest` first for a search, `oldest` first for a live view reading forward from `from`. */
  readonly order?: 'newest' | 'oldest' | undefined;
  /**
   * Reading forward: how many lines at exactly `from` the reader already has, in the order of
   * FORWARD_ORDER; they are skipped (#602). Ignored newest first.
   */
  readonly after?: number | undefined;
}

/**
 * The LogsQL query of a search: filters on labels the control plane wrote, from identifiers it
 * validated, and the person's text as one quoted substring, which cannot add a filter or a pipe.
 */
export function logsQuery(search: LogSearch): string {
  if (!UUID.test(search.organizationId) || !UUID.test(search.applicationId))
    throw new Error('invalid log search scope');
  const parts = [
    `{org="${search.organizationId}",app="${search.applicationId}"}`,
    `_time:[${exactTime(search.fromExact) ?? search.from.toISOString()}, ${search.to.toISOString()}]`,
    // An action's output is read with its deployment, never with the application's lines.
    '-stream:=build',
    '-stream:=release',
  ];
  if (search.stream) parts.push(`stream:=${search.stream}`);
  if (search.instance !== undefined) parts.push(`instance:="${String(search.instance)}"`);
  if (search.text) parts.push(`*${quoted(search.text)}*`);
  if (search.order === 'oldest')
    return `${parts.join(' ')} ${forwardSort(FORWARD_ORDER, search.after, search.fromExact, search.limit)}`;
  return `${parts.join(' ')} | sort by (_time desc) | limit ${String(search.limit)}`;
}

const EXACT_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A time with up to nine digits of fraction, in UTC as it may go into the query; else undefined.
 * One written with an offset is moved to UTC with its whole fraction, as the same time in UTC is.
 */
export function exactTime(value: string | undefined): string | undefined {
  const match = value === undefined ? null : EXACT_TIME.exec(value);
  if (!match) return undefined;
  const [, seconds, fraction = '', zone] = match;
  if (zone === 'Z') return value;
  // An offset is whole minutes: moving the seconds moves the time, and the fraction stays as is.
  const at = new Date(`${seconds}${zone}`);
  return Number.isNaN(at.getTime()) ? undefined : `${at.toISOString().slice(0, 19)}${fraction}Z`;
}

/** A LogsQL quoted string: backslashes and quotes escaped, control characters removed. */
export function quoted(text: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are what is removed
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return `"${clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** One line of a search's answer, as the API returns it. */
export interface LogLine {
  readonly time: string;
  readonly stream: 'stdout' | 'stderr';
  readonly instance: number;
  readonly line: string;
  readonly truncated: boolean;
}

/** A line of VictoriaLogs' answer, or undefined when it is not one Shipkeep wrote. */
export function logLineOf(record: unknown): LogLine | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const value = record as Record<string, unknown>;
  const time = fullTime(value['_time']);
  const line = storedText(value['_msg']);
  const stream = value['stream'];
  const instance = value['instance'];
  if (
    time === undefined ||
    typeof line !== 'string' ||
    (stream !== 'stdout' && stream !== 'stderr') ||
    typeof instance !== 'string' ||
    !/^\d{1,3}$/.test(instance)
  )
    return undefined;
  return {
    time,
    stream,
    instance: Number(instance),
    line,
    truncated: value['truncated'] === 'true',
  };
}

/**
 * A stored line's text. VictoriaLogs keeps a blank line without `_msg`, since the control plane
 * runs it with `-defaultMsgValue=` empty: read back, it is blank again, never its own placeholder.
 */
function storedText(value: unknown): unknown {
  return value === undefined ? '' : value;
}

/** A line's time in RFC 3339 with nine digits of fraction, as Docker stamps it. */
export function logTime(time: Date, nanos: number): string {
  return `${time.toISOString().slice(0, 19)}.${String(nanos).padStart(9, '0')}Z`;
}

const STORED_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,9}|)Z$/;

/**
 * A time VictoriaLogs answered, with nine digits of fraction: it trims trailing zeros, and times
 * of one length sort as text. Undefined when it is not such a time.
 */
function fullTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = STORED_TIME.exec(value);
  if (!match) return undefined;
  return `${match[1]}.${match[2].slice(1).padEnd(9, '0')}Z`;
}

/** Where a forward read goes on (#602): the time of the last line read, and how many at it. */
export interface LogCursor {
  readonly from: string;
  readonly after: number;
}

/**
 * Where a forward read of `records`, as the store answered them in the order of the read, goes on
 * (#602): undefined unless the answer was full, for then more may follow. The next read starts at
 * the last record's time and skips the records at it already read: those of this answer, and the
 * ones the read itself skipped when its `from` was that time. Counted on the records, before
 * repeats are taken out, as the store counts them. Past MAX_LOG_AFTER records at one time, the
 * next read starts a nanosecond later: the rest of that burst is not read, and the reader moves on
 * rather than read it again from its start.
 */
export function nextCursor(
  records: readonly unknown[],
  limit: number,
  from: string | undefined,
  after: number | undefined,
): LogCursor | undefined {
  if (records.length < limit) return undefined;
  const times = records.map((record) =>
    record && typeof record === 'object'
      ? fullTime((record as Record<string, unknown>)['_time'])
      : undefined,
  );
  const last = times.at(-1);
  if (last === undefined) return undefined;
  const atLast = times.filter((time) => time === last).length;
  const next = (last === fullTime(exactTime(from)) ? (after ?? 0) : 0) + atLast;
  return next > MAX_LOG_AFTER
    ? { from: nanosecondAfter(last), after: 0 }
    : { from: last, after: next };
}

/** The time a nanosecond after `time`, both with nine digits of fraction (`fullTime`). */
function nanosecondAfter(time: string): string {
  const seconds = time.slice(0, 19);
  const fraction = Number(time.slice(20, 29)) + 1;
  if (fraction < 1_000_000_000) return `${seconds}.${String(fraction).padStart(9, '0')}Z`;
  const next = new Date(new Date(`${seconds}Z`).getTime() + 1000);
  return `${next.toISOString().slice(0, 19)}.000000000Z`;
}

/**
 * The lines without repeats, in their order. An agent sends a line again after an outage (at least
 * once, ADR 0029); the copy has the same time, replica, stream and text, so it shows once.
 */
export function distinctLines(lines: readonly LogLine[]): LogLine[] {
  const seen = new Set<string>();
  return lines.filter((line) => {
    const key = JSON.stringify([line.time, line.instance, line.stream, line.line]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A search of one deployment's build or release task output (ADR 0032), read from `from`. */
export interface OutputSearch {
  readonly organizationId: string;
  readonly applicationId: string;
  readonly deploymentId: string;
  readonly output: ActionOutput;
  readonly from: Date;
  /** `from` to the nanosecond, as a live view gives the time of its last line. */
  readonly fromExact?: string | undefined;
  readonly to: Date;
  readonly limit: number;
  /** How many lines at exactly `from` the reader already has; they are skipped (#602). */
  readonly after?: number | undefined;
}

/**
 * The LogsQL query of a deployment's build or release task output: the lines the control plane
 * labelled with that deployment and that output, oldest first, from values it validated.
 */
export function outputLogsQuery(search: OutputSearch): string {
  if (
    !UUID.test(search.organizationId) ||
    !UUID.test(search.applicationId) ||
    !UUID.test(search.deploymentId) ||
    !ACTION_OUTPUTS.includes(search.output)
  )
    throw new Error('invalid output search scope');
  const output = search.output;
  return [
    `{org="${search.organizationId}",app="${search.applicationId}",instance="${output}",stream="${output}"}`,
    `deployment:="${search.deploymentId}"`,
    `_time:[${exactTime(search.fromExact) ?? search.from.toISOString()}, ${search.to.toISOString()}]`,
    // One instance and one stream: the text alone orders lines stamped alike.
    forwardSort('_time, _msg', search.after, search.fromExact, search.limit),
  ].join(' ');
}

/** One line of a build's or a release task's output, as the API returns it. */
export interface OutputLine {
  readonly time: string;
  readonly line: string;
  readonly truncated: boolean;
}

/** A line of that output in VictoriaLogs' answer, or undefined when it is not one. */
export function outputLineOf(record: unknown, output: ActionOutput): OutputLine | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const value = record as Record<string, unknown>;
  const time = fullTime(value['_time']);
  const line = storedText(value['_msg']);
  if (
    time === undefined ||
    typeof line !== 'string' ||
    value['stream'] !== output ||
    value['instance'] !== output
  )
    return undefined;
  return { time, line, truncated: value['truncated'] === 'true' };
}

/** The lines without the copies an agent sent again after an outage, in their order. */
export function distinctOutputLines(lines: readonly OutputLine[]): OutputLine[] {
  const seen = new Set<string>();
  return lines.filter((line) => {
    const key = JSON.stringify([line.time, line.line]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
