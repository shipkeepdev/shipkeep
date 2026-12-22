/** Lines kept around each change in a diff. */
const CONTEXT = 3;
/** The largest middle a diff aligns line by line; a longer one is shown removed, then added. */
const MAX_ALIGNED_CELLS = 250_000;

/** A line of a diff, or a run of unchanged lines left out. */
export type DiffLine =
  | { readonly kind: 'same' | 'removed' | 'added'; readonly text: string }
  | { readonly kind: 'skipped'; readonly count: number };

/**
 * The lines `after` changes in `before`, with three unchanged lines around each change; longer
 * unchanged runs are counted, not shown. Nothing for equal texts.
 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = lines(before);
  const b = lines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const middle = align(a.slice(start, a.length - end), b.slice(start, b.length - end));
  if (!middle.some((line) => line.kind !== 'same')) return [];
  const all: { kind: 'same' | 'removed' | 'added'; text: string }[] = [
    ...a.slice(0, start).map((text) => ({ kind: 'same' as const, text })),
    ...middle,
    ...a.slice(a.length - end).map((text) => ({ kind: 'same' as const, text })),
  ];
  return hunks(all);
}

function lines(text: string): string[] {
  const split = text.split(/\r?\n/);
  // A final line break ends the last line; it does not start another.
  if (split.at(-1) === '') split.pop();
  return split;
}

/** Aligns two runs of lines on their longest common subsequence, when that stays small. */
function align(
  a: readonly string[],
  b: readonly string[],
): { kind: 'same' | 'removed' | 'added'; text: string }[] {
  if (a.length * b.length > MAX_ALIGNED_CELLS)
    return [
      ...a.map((text) => ({ kind: 'removed' as const, text })),
      ...b.map((text) => ({ kind: 'added' as const, text })),
    ];
  const width = b.length + 1;
  // common[i * width + j]: the longest common subsequence of a[i..] and b[j..]. Every index stays
  // within the table: i <= a.length and j <= b.length.
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i * width + j] =
        a[i] === b[j]
          ? common[(i + 1) * width + j + 1] + 1
          : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
  const out: { kind: 'same' | 'removed' | 'added'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (
      i < a.length &&
      (j >= b.length || common[(i + 1) * width + j] >= common[i * width + j + 1])
    ) {
      out.push({ kind: 'removed', text: a[i] });
      i++;
    } else {
      out.push({ kind: 'added', text: b[j] });
      j++;
    }
  }
  return out;
}

/** Keeps the changed lines and three unchanged ones around each; counts the others. */
function hunks(all: readonly { kind: 'same' | 'removed' | 'added'; text: string }[]): DiffLine[] {
  const near = all.map((line, index) =>
    all
      .slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1)
      .some((other) => other.kind !== 'same'),
  );
  const out: DiffLine[] = [];
  let skipped = 0;
  all.forEach((line, index) => {
    if (line.kind !== 'same' || near[index]) {
      if (skipped) out.push({ kind: 'skipped', count: skipped });
      skipped = 0;
      out.push(line);
    } else skipped++;
  });
  if (skipped) out.push({ kind: 'skipped', count: skipped });
  return out;
}
