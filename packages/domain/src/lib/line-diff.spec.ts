import { lineDiff } from './line-diff.js';

describe('the lines of a change', () => {
  it('shows each change with three lines around it, and counts the rest', () => {
    const before = Array.from({ length: 20 }, (_, index) => `line ${String(index + 1)}`).join('\n');
    const after = before.replace('line 10', 'line ten');
    expect(lineDiff(before, after)).toEqual([
      { kind: 'skipped', count: 6 },
      { kind: 'same', text: 'line 7' },
      { kind: 'same', text: 'line 8' },
      { kind: 'same', text: 'line 9' },
      { kind: 'removed', text: 'line 10' },
      { kind: 'added', text: 'line ten' },
      { kind: 'same', text: 'line 11' },
      { kind: 'same', text: 'line 12' },
      { kind: 'same', text: 'line 13' },
      { kind: 'skipped', count: 7 },
    ]);
  });

  it('keeps apart changes far from each other, and joins close ones', () => {
    const before = Array.from({ length: 30 }, (_, index) => `l${String(index)}`);
    const after = [...before];
    after[2] = 'two';
    after[25] = 'twenty-five';
    const diff = lineDiff(before.join('\n'), after.join('\n'));
    expect(diff.filter((line) => line.kind === 'skipped')).toEqual([
      { kind: 'skipped', count: 16 },
      { kind: 'skipped', count: 1 },
    ]);
    expect(diff.flatMap((line) => (line.kind === 'added' ? [line.text] : []))).toEqual([
      'two',
      'twenty-five',
    ]);
  });

  it('finds the lines kept between changes, and has nothing to show for equal texts', () => {
    expect(lineDiff('a\nb\nc\nd', 'a\nx\nc\ny\nd')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'x' },
      { kind: 'same', text: 'c' },
      { kind: 'added', text: 'y' },
      { kind: 'same', text: 'd' },
    ]);
    expect(lineDiff('same\n', 'same\n')).toEqual([]);
  });

  it('stays bounded on large files: a long middle is shown removed, then added', () => {
    const before = Array.from({ length: 3000 }, (_, index) => `a${String(index)}`).join('\n');
    const after = Array.from({ length: 3000 }, (_, index) => `b${String(index)}`).join('\n');
    const diff = lineDiff(before, after);
    expect(diff.filter((line) => line.kind === 'removed')).toHaveLength(3000);
    expect(diff.filter((line) => line.kind === 'added')).toHaveLength(3000);
  });

  it('CRLF and LF produce no changes for identical content', () => {
    expect(lineDiff('a\r\nb\r\n', 'a\nb\n')).toEqual([]);
    expect(lineDiff('a\r\nb', 'a\nb')).toEqual([]);
  });

  it('CRLF and LF with a change show one removal and one addition with no stray \\\\r', () => {
    expect(lineDiff('a\r\nb\r\n', 'a\nc\n')).toEqual([
      { kind: 'same', text: 'a' },
      { kind: 'removed', text: 'b' },
      { kind: 'added', text: 'c' },
    ]);
  });

  it('empty string vs one-line file in both directions', () => {
    expect(lineDiff('', 'a\n')).toEqual([{ kind: 'added', text: 'a' }]);
    expect(lineDiff('a\n', '')).toEqual([{ kind: 'removed', text: 'a' }]);
  });
});
