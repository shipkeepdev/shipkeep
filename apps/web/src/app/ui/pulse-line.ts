/**
 * What the trace of something that runs says: it beats while that answers, it is flat once it does
 * not, and it beats faintly during an operation, whose outcome is not known yet.
 */
export type Pulse = 'beats' | 'faint' | 'flat';

/** One heartbeat as a monitor draws it, from -1 to 1. */
const BEAT = [
  0.06, 0.13, 0.16, 0.12, 0.04, 0, -0.14, 0.55, 1, 0.3, -0.42, -0.12, 0, 0.02, 0.08, 0.17, 0.24,
  0.22, 0.12, 0.03,
];
/** Samples from one beat to the next. */
export const PERIOD = 34;
/** Always more than a period, so that a trace that beats never looks flat. */
export const SAMPLES = 54;
const heightOf = (pulse: Pulse): number => (pulse === 'faint' ? 0.35 : 1);

/** The line of one trace, its newest sample last. It enters from the right, as on a monitor. */
export class PulseLine {
  private readonly line: number[] = [];
  /** How far the beat under way is: what started is always drawn to its end. */
  private at: number;
  private height = 1;

  constructor(
    private pulse: Pulse,
    offset = 0,
  ) {
    this.at = offset % PERIOD;
    // As if it had been running: a page that opens must not show a flat line first.
    this.fill();
  }

  get samples(): readonly number[] {
    return this.line;
  }

  /** Nothing moves any more: the line is flat, and stays so. */
  get still(): boolean {
    return this.pulse === 'flat' && this.line.every((value) => value === 0);
  }

  become(pulse: Pulse): void {
    this.pulse = pulse;
  }

  advance(steps: number): void {
    for (let step = 0; step < steps; step++) {
      if (this.at === 0) this.height = heightOf(this.pulse);
      const beating = this.at > 0 || this.pulse !== 'flat';
      this.line.push(beating ? (BEAT[this.at] ?? 0) * this.height : 0);
      if (beating) this.at = (this.at + 1) % PERIOD;
      if (this.line.length > SAMPLES) this.line.shift();
    }
  }

  /** The whole line as it will be: for the first drawing, and for those who want no motion. */
  fill(): void {
    if (this.pulse === 'flat') this.at = 0;
    // Nothing is played here: no beat of the state before is left to end.
    this.height = heightOf(this.pulse);
    this.advance(SAMPLES);
  }
}
