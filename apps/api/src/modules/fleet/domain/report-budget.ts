/**
 * How many state reports of one agent stream the control plane handles (issue #659): a burst of
 * REPORT_BURST, then one every REPORT_EVERY_MS. An agent samples its state every second and sends
 * a report when it changed, and every 30 seconds otherwise: a deployment's few changes pass at
 * once, while a state that flaps, or an agent that floods, is handled at most every 5 seconds.
 */
export const REPORT_BURST = 10;
export const REPORT_EVERY_MS = 5_000;

/** A token bucket over a clock in milliseconds, without timers: each take reads the time. */
export class ReportBudget {
  private tokens: number;
  private refilledAt: number;

  constructor(
    now: number,
    private readonly burst = REPORT_BURST,
    private readonly everyMs = REPORT_EVERY_MS,
  ) {
    this.tokens = burst;
    this.refilledAt = now;
  }

  /** Takes the place of one report at `now`, or says there is none free. */
  take(now: number): boolean {
    // A clock set back restarts the count, rather than holding reports until it catches up.
    if (now < this.refilledAt) this.refilledAt = now;
    const earned = Math.floor((now - this.refilledAt) / this.everyMs);
    this.tokens = Math.min(this.burst, this.tokens + earned);
    this.refilledAt += earned * this.everyMs;
    if (this.tokens === 0) return false;
    // A full bucket earns nothing: the next place comes everyMs after this one is taken.
    if (this.tokens === this.burst) this.refilledAt = now;
    this.tokens -= 1;
    return true;
  }
}
