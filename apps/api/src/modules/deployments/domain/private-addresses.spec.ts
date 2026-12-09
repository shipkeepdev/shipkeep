import { describe, expect, it } from 'vitest';

import { lowestFree } from './private-addresses';

describe('the lowest free value (ADR 0034)', () => {
  it('takes the lowest value of the range that nothing holds', () => {
    expect(lowestFree([], 0, 63)).toBe(0);
    expect(lowestFree([0, 1, 3], 0, 63)).toBe(2);
    expect(lowestFree([2, 3, 2], 2, 30)).toBe(4);
    // A value outside the range holds nothing.
    expect(lowestFree([1, 31, 99], 2, 30)).toBe(2);
  });

  it('gives nothing when every value is held', () => {
    expect(
      lowestFree(
        Array.from({ length: 64 }, (_, index) => index),
        0,
        63,
      ),
    ).toBeUndefined();
    expect(
      lowestFree(
        Array.from({ length: 29 }, (_, index) => index + 2),
        2,
        30,
      ),
    ).toBeUndefined();
  });
});
