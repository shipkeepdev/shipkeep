import { PERIOD, PulseLine, SAMPLES } from './pulse-line';

const peak = (line: PulseLine) => Math.max(...line.samples);

describe('PulseLine', () => {
  it('opens on a line that already beats, wherever the beat is', () => {
    for (let offset = 0; offset < PERIOD; offset++) {
      const line = new PulseLine('beats', offset);
      expect(line.samples).toHaveLength(SAMPLES);
      for (let step = 0; step < PERIOD; step++) {
        expect(peak(line)).toBe(1);
        line.advance(1);
      }
    }
  });

  it('opens flat when nothing answers, and has nothing to move', () => {
    const line = new PulseLine('flat', 7);
    expect(line.samples).toEqual(new Array(SAMPLES).fill(0));
    expect(line.still).toBe(true);
  });

  it('goes flat from the right once it stops: the last beat ends, then no other starts', () => {
    const line = new PulseLine('beats');
    line.become('flat');
    expect(line.still).toBe(false);
    line.advance(PERIOD + 5);
    expect(line.samples.slice(-5)).toEqual([0, 0, 0, 0, 0]);
    line.advance(SAMPLES);
    expect(line.still).toBe(true);
  });

  it('beats again when it answers again', () => {
    const line = new PulseLine('flat');
    line.become('beats');
    expect(line.still).toBe(false);
    line.advance(PERIOD);
    expect(peak(line)).toBe(1);
  });

  it('beats faintly during an operation, at full height after it', () => {
    const line = new PulseLine('faint');
    expect(peak(line)).toBeCloseTo(0.35);
    line.become('beats');
    line.advance(SAMPLES + PERIOD);
    expect(peak(line)).toBe(1);
  });

  it('is drawn whole as the state is now, whatever beat was under way', () => {
    for (let offset = 0; offset < PERIOD; offset++) {
      const line = new PulseLine('beats', offset);
      line.become('faint');
      line.fill();
      expect(peak(line)).toBeCloseTo(0.35);
      line.become('flat');
      line.fill();
      expect(peak(line)).toBe(0);
    }
  });

  it('never keeps more than the trace shows', () => {
    const line = new PulseLine('beats');
    line.advance(1000);
    expect(line.samples).toHaveLength(SAMPLES);
  });
});
