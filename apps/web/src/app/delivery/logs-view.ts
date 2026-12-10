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
 * Where a forward read goes on (#602): a time, and how many lines at exactly that time were read
 * already, as the server counts them. Lines stamped alike can outnumber a page.
 */
export interface ForwardCursor {
  readonly from: string;
  readonly after?: number | undefined;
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
    if (!next || (next.from === cursor.from && (next.after ?? 0) <= (cursor.after ?? 0)))
      return { lines };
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
