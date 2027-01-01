import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PulseTrace, type Traced } from './pulse';

@Component({
  imports: [PulseTrace],
  template: `@if (shown()) {
    <sk-pulse [status]="status()" column />
  }`,
})
class Host {
  readonly shown = signal(true);
  readonly status = signal<Traced>({ color: '#00ff00', pulse: 'beats' });
}

describe('the trace of something that runs', () => {
  let see: (canvas: Element, isIntersecting: boolean) => void = () => undefined;
  const unobserved: Element[] = [];
  const calm = {
    matches: false,
    change: (): void => undefined,
    addEventListener: (_event: string, listener: () => void) => {
      calm.change = listener;
    },
  };
  /** The clocks that run: one at most, and none when nothing moves. */
  const clocks = new Map<number, () => void>();
  let started = 0;
  /** The color of each drawing, in order. */
  const drawn: string[] = [];
  /** How high the line of each drawing goes, in pixels. */
  const peaks: number[] = [];
  let top = 11;
  let now = 0;

  beforeAll(() => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(told: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
          see = (target, isIntersecting) => {
            told([{ target, isIntersecting }]);
          };
        }
        observe = () => undefined;
        unobserve = (canvas: Element) => unobserved.push(canvas);
      },
    );
    vi.stubGlobal('matchMedia', () => calm);
    vi.stubGlobal('setInterval', (tick: () => void) => {
      clocks.set(++started, tick);
      return started;
    });
    vi.stubGlobal('clearInterval', (clock: number) => clocks.delete(clock));
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const nothing = () => undefined;
    const context = {
      setTransform: nothing,
      clearRect: nothing,
      createLinearGradient: () => ({ addColorStop: nothing }),
      beginPath: nothing,
      lineTo: (_x: number, y: number) => {
        top = Math.min(top, y);
      },
      stroke: () => {
        // The trace is 16 pixels high, and a flat line is at 11.
        peaks.push(11 - top);
        top = 11;
      },
      arc: nothing,
      fill: nothing,
      set fillStyle(color: string) {
        drawn.push(color);
      },
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as never);
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    calm.matches = false;
    clocks.clear();
    drawn.length = peaks.length = unobserved.length = 0;
  });

  // What a screen leaves behind stops at the next tick, whatever the test did.
  afterEach(() => {
    TestBed.resetTestingModule();
    expect(second()).toBe(false);
  });

  const open = async () => {
    const fixture = TestBed.createComponent(Host);
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    const canvas = element.querySelector('canvas');
    if (!canvas) throw new Error('No trace was drawn.');
    return { fixture, element, canvas };
  };
  /** Lets a second pass, and says whether the clock goes on. */
  const second = () => {
    now += 1000;
    for (const tick of [...clocks.values()]) tick();
    return clocks.size > 0;
  };

  it('is drawn only while it is on the screen', async () => {
    const { fixture, canvas } = await open();
    expect(clocks.size).toBe(0);
    see(canvas, true);
    expect(drawn).toEqual(['#00ff00']);
    expect(second()).toBe(true);
    expect(drawn.length).toBeGreaterThan(1);
    see(canvas, false);
    expect(second()).toBe(false);
    fixture.destroy();
  });

  it('rests when nobody is there, and goes on at the first move', async () => {
    const { fixture, canvas } = await open();
    see(canvas, true);
    for (let i = 0; i < 29; i++) expect(second()).toBe(true);
    second();
    expect(second()).toBe(false);
    const before = drawn.length;
    document.dispatchEvent(new Event('pointermove'));
    expect(second()).toBe(true);
    expect(drawn.length).toBeGreaterThan(before);

    // Left alone again: the same state read once more is no news, another one is played.
    for (let i = 0; i < 31; i++) second();
    fixture.componentInstance.status.set({ color: '#00ff00', pulse: 'beats' });
    await fixture.whenStable();
    expect(clocks.size).toBe(0);
    fixture.componentInstance.status.set({ color: '#ff0000', pulse: 'flat' });
    await fixture.whenStable();
    expect(second()).toBe(true);
    fixture.destroy();
  });

  it('goes flat when it stops, then stops the clock', async () => {
    const { fixture, element, canvas } = await open();
    see(canvas, true);
    fixture.componentInstance.status.set({ color: '#ff0000', pulse: 'flat' });
    await fixture.whenStable();
    expect(element.querySelector('sk-pulse')?.getAttribute('data-pulse')).toBe('flat');
    expect(drawn.at(-1)).toBe('#ff0000');
    expect(second()).toBe(true);
    for (let i = 0; i < 5; i++) second();
    expect(clocks.size).toBe(0);

    // Stopped on purpose now: the same flat line, in another color.
    fixture.componentInstance.status.set({ color: '#777777', pulse: 'flat' });
    await fixture.whenStable();
    expect(drawn.at(-1)).toBe('#777777');
    expect(clocks.size).toBe(0);

    fixture.componentInstance.status.set({ color: '#00ff00', pulse: 'beats' });
    await fixture.whenStable();
    expect(clocks.size).toBe(1);
    fixture.destroy();
  });

  it('does not move for people who ask for less motion, and still says what it says', async () => {
    calm.matches = true;
    const { fixture, canvas } = await open();
    see(canvas, true);
    expect(drawn).toEqual(['#00ff00']);
    fixture.componentInstance.status.set({ color: '#ff0000', pulse: 'flat' });
    await fixture.whenStable();
    expect(drawn.at(-1)).toBe('#ff0000');
    expect(clocks.size).toBe(0);
    fixture.destroy();
  });

  it('is drawn as it will be when less motion is asked for while it plays', async () => {
    const { fixture, canvas } = await open();
    see(canvas, true);
    fixture.componentInstance.status.set({ color: '#ff0000', pulse: 'flat' });
    await fixture.whenStable();
    const before = drawn.length;
    // The last beat is still on the screen, and nothing will push it out.
    expect(peaks.at(-1)).toBeGreaterThan(0);
    calm.matches = true;
    calm.change();
    expect(drawn).toHaveLength(before + 1);
    expect(peaks.at(-1)).toBe(0);
    expect(second()).toBe(false);
    fixture.destroy();
  });

  it('is hidden from screen readers, and let go with its screen', async () => {
    const { fixture, canvas } = await open();
    expect(canvas.getAttribute('aria-hidden')).toBe('true');
    see(canvas, true);
    fixture.componentInstance.shown.set(false);
    await fixture.whenStable();
    expect(unobserved).toEqual([canvas]);
    expect(second()).toBe(false);
    fixture.destroy();
  });

  it('is a dot for what does not run, in the room of a trace', async () => {
    const { fixture, element } = await open();
    fixture.componentInstance.status.set({ color: '#00ff00' });
    await fixture.whenStable();
    expect(element.querySelector('canvas')).toBeNull();
    expect(element.querySelector<HTMLElement>('.dot')?.style.background).not.toBe('');
    expect(element.querySelector('sk-pulse')?.classList).toContain('w-[42px]');
    fixture.destroy();
  });
});
