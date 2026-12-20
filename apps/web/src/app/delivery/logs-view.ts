import type { LogLine, OutputLine } from './delivery-api';

/** Lines the view keeps; older ones scroll away. */
export const MAX_LINES = 1000;

/** A line's key: the same line can come back when the view asks again from its newest time. */
export function lineKey(line: LogLine): string {
  return `${line.time}|${String(line.instance)}|${line.stream}|${line.line}`;
}

/** The lines shown, newest first: fresh ones on top of the known ones, without repeats. */
export function mergeLines(known: readonly LogLine[], fresh: readonly LogLine[]): LogLine[] {
  const seen = new Set(known.map(lineKey));
  const added = fresh.filter((line) => {
    const key = lineKey(line);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return [...added, ...known]
    .sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0))
    .slice(0, MAX_LINES);
}

/** HH:MM:SS of a line, in the viewer's time zone. */
export function clock(time: string): string {
  const at = new Date(time);
  if (Number.isNaN(at.getTime())) return '';
  return at.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/** A line of a database: the level its engine gave it, and what it says. */
export interface LeveledLine {
  /** Null on a line without one, which stays whole. */
  readonly level: string | null;
  readonly tone: 'plain' | 'warn' | 'bad';
  readonly text: string;
}
/**
 * What an engine writes before a message: its own time and process, then the level or the part of a
 * message. PostgreSQL's, then MySQL's and MariaDB's, whose images write alike, then Redis's, which is
 * one character.
 */
const LEVELS = [
  /^(?:\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})? \S{1,10} \[\d{1,10}\] )?(DEBUG[1-5]?|INFO|NOTICE|LOG|WARNING|ERROR|FATAL|PANIC|DETAIL|HINT|QUERY|CONTEXT|LOCATION|STATEMENT): +/,
  /^\d{4}-\d\d-\d\d[T ] ?\d{1,2}:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)? (?:\d{1,20} )?\[(System|Note|Warning|Error)\] +/i,
  /^\d{1,10}:[A-Z] \d{1,2} [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d\.\d{3} ([.*#-]) +/,
] as const;
const REDIS_LEVELS: Readonly<Record<string, string>> = {
  '.': 'DEBUG',
  '-': 'VERBOSE',
  '*': 'NOTICE',
  '#': 'WARNING',
};
/** MongoDB's, whose lines are JSON: `D` has a number after it. */
const MONGODB_LEVELS: Readonly<Record<string, string>> = {
  D: 'DEBUG',
  I: 'INFO',
  W: 'WARNING',
  E: 'ERROR',
  F: 'FATAL',
};
const TONES: Readonly<Record<string, LeveledLine['tone']>> = {
  WARNING: 'warn',
  ERROR: 'bad',
  FATAL: 'bad',
  PANIC: 'bad',
};

/** A line of MongoDB: the part of it that speaks, what it says, and its details as they are written. */
function ofMongodb(line: string): LeveledLine | null {
  if (!line.startsWith('{"t":{"$date":')) return null;
  let said: unknown;
  try {
    said = JSON.parse(line);
  } catch {
    // Cut short, for example.
    return null;
  }
  const { s, c, msg, attr } = said as Readonly<Record<string, unknown>>;
  const level = typeof s === 'string' ? MONGODB_LEVELS[s.slice(0, 1)] : undefined;
  if (!level || typeof c !== 'string' || typeof msg !== 'string') return null;
  const details = attr === undefined ? '' : ` ${JSON.stringify(attr)}`;
  return { level, tone: TONES[level] ?? 'plain', text: `${c}: ${msg}${details}` };
}

/** Reads the level of a line. Engines write every level to stderr, which says nothing. */
export function leveled(line: string): LeveledLine {
  const mongodb = ofMongodb(line);
  if (mongodb) return mongodb;
  const found = LEVELS.map((pattern) => pattern.exec(line)).find((match) => match !== null);
  const said = found?.[1] ?? '';
  const level = REDIS_LEVELS[said] ?? said.toUpperCase();
  if (!found || !level) return { level: null, tone: 'plain', text: line };
  return { level, tone: TONES[level] ?? 'plain', text: line.slice(found[0].length) };
}

/**
 * How far before its newest line a live view reads again: lines from several servers reach the
 * store in batches, so one stamped a little earlier may arrive after a later one.
 */
export const OVERLAP_MS = 3000;

/** Where a live read starts: OVERLAP_MS before the newest line shown, repeats merged away. */
export function overlapFrom(newest: string): string {
  return new Date(Date.parse(newest) - OVERLAP_MS).toISOString();
}

/** Pages a live view reads at most on each tick before it waits for the next. */
export const FORWARD_ROUNDS = 5;

/**
 * Where a forward read goes on (#602, #666): a time, and the key of the last line read at exactly
 * that time, as the server gave them. Lines stamped alike can outnumber a page.
 */
export interface ForwardCursor {
  readonly from: string;
  readonly key?: string | undefined;
}

/** One page of a forward read: its lines, and where the next page goes on when this one was full. */
export interface ForwardPage<L> {
  readonly lines: readonly L[];
  readonly next?: ForwardCursor | undefined;
}

/** What a forward read found, and where the next one goes on when it stopped before the end. */
export interface ForwardRead<L extends { readonly time: string } = LogLine> {
  readonly lines: L[];
  /** Set when the last page came back full after its rounds: more lines wait from there. */
  readonly resume?: ForwardCursor | undefined;
}

/**
 * The lines after `from`, oldest first, read page by page while the server says more follow: a
 * burst larger than one page is read whole, even one whose lines all carry the same time (#602).
 * A cursor that does not move ends the reading. When the rounds run out, the read says where to go
 * on, so the next one does not read the same lines again.
 */
export async function readForward<L extends { readonly time: string }>(
  page: (at: ForwardCursor) => Promise<ForwardPage<L>>,
  from: ForwardCursor,
  rounds = FORWARD_ROUNDS,
): Promise<ForwardRead<L>> {
  const lines: L[] = [];
  let cursor = from;
  for (let round = 0; round < rounds; round++) {
    const answer = await page(cursor);
    lines.push(...answer.lines);
    const next = answer.next;
    if (!next || (next.from === cursor.from && next.key === cursor.key)) return { lines };
    cursor = next;
  }
  return { lines, resume: cursor };
}

/** Lines of one output the deployment page keeps: as many as the agent holds. */
export const MAX_OUTPUT_LINES = 8192;

/** An output line's key: the same line comes back when the page reads again from a little before. */
export function outputLineKey(line: OutputLine): string {
  return `${line.time}|${line.line}`;
}

/**
 * A build's or a release task's output, oldest first: fresh lines among the known ones, without
 * repeats, and how many of the oldest went to keep MAX_OUTPUT_LINES.
 */
export function mergeOutputLines(
  known: readonly OutputLine[],
  fresh: readonly OutputLine[],
): { lines: OutputLine[]; dropped: number } {
  const seen = new Set(known.map(outputLineKey));
  const added = fresh.filter((line) => {
    const key = outputLineKey(line);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // Times have nine digits of fraction: as text they sort as times.
  const all = [...known, ...added].sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  const dropped = Math.max(0, all.length - MAX_OUTPUT_LINES);
  return { lines: all.slice(dropped), dropped };
}
