import { REPORT_BURST, REPORT_EVERY_MS, ReportBudget } from './report-budget';

/** How many of `count` takes at `now` succeed. */
function takes(budget: ReportBudget, now: number, count: number): number {
  let taken = 0;
  for (let i = 0; i < count; i++) if (budget.take(now)) taken++;
  return taken;
}

describe('ReportBudget', () => {
  it('lets a burst through, then one report every 5 seconds', () => {
    const budget = new ReportBudget(0);
    expect(takes(budget, 0, REPORT_BURST + 5)).toBe(REPORT_BURST);
    expect(budget.take(REPORT_EVERY_MS - 1)).toBe(false);
    expect(budget.take(REPORT_EVERY_MS)).toBe(true);
    expect(budget.take(REPORT_EVERY_MS)).toBe(false);
    // Time not used for a place is kept: 9.999 s after the last one, the next is 1 ms away.
    expect(budget.take(2 * REPORT_EVERY_MS - 1)).toBe(false);
    expect(budget.take(2 * REPORT_EVERY_MS)).toBe(true);
    // Two intervals earn two places.
    expect(takes(budget, 4 * REPORT_EVERY_MS, 3)).toBe(2);
  });

  it('never lets the normal 30-second cadence wait', () => {
    const budget = new ReportBudget(0);
    for (let i = 0; i < 1000; i++) expect(budget.take(i * 30_000)).toBe(true);
  });

  it('keeps no more than a burst through a long quiet time', () => {
    const budget = new ReportBudget(0);
    expect(takes(budget, 0, 3)).toBe(3);
    expect(takes(budget, 3600_000, REPORT_BURST + 5)).toBe(REPORT_BURST);
    expect(budget.take(3600_000 + REPORT_EVERY_MS)).toBe(true);
  });

  it('counts the interval from the place taken out of a full bucket', () => {
    const budget = new ReportBudget(0);
    // Full until 62.5 s: the next place comes 5 s after the one taken then, not at 65 s.
    expect(budget.take(62_500)).toBe(true);
    expect(takes(budget, 62_500, REPORT_BURST)).toBe(REPORT_BURST - 1);
    expect(budget.take(62_500 + REPORT_EVERY_MS - 1)).toBe(false);
    expect(budget.take(62_500 + REPORT_EVERY_MS)).toBe(true);
  });

  it('restarts its count when the clock is set back', () => {
    const budget = new ReportBudget(100_000);
    expect(takes(budget, 100_000, REPORT_BURST)).toBe(REPORT_BURST);
    // An hour back: nothing is earned for the time going backwards, nor held until it returns.
    expect(budget.take(100_000 - 3600_000)).toBe(false);
    expect(budget.take(100_000 - 3600_000 + REPORT_EVERY_MS)).toBe(true);
  });
});
