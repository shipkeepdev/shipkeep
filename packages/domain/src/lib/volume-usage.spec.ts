import { usageLevel } from './volume-usage.js';

const GIB = 2 ** 30;

describe('usageLevel', () => {
  it('warns from 80 % of the size, and says when it is passed', () => {
    for (const [used, level] of [
      [null, 'ok'],
      [0, 'ok'],
      [4 * GIB - 1, 'ok'],
      [4 * GIB, 'high'],
      [5 * GIB, 'high'],
      [5 * GIB + 1, 'over'],
    ] as const)
      expect(usageLevel(used, 5 * GIB), String(used)).toBe(level);
  });
});
