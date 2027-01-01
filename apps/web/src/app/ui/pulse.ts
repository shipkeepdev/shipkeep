import {
  booleanAttribute,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  input,
  untracked,
  viewChild,
} from '@angular/core';

import { type Pulse, PulseLine, SAMPLES } from './pulse-line';

/** What a trace shows: a `Status`, or anything with its color and its pulse. */
export interface Traced {
  /** A color and not a variable: a canvas draws with it. */
  readonly color: string;
  /** Absent for what does not run, such as a deployment that ended. */
  readonly pulse?: Pulse;
}

/** CSS pixels, but for the speed: samples a second. */
const TRACE = { width: 42, height: 16, middle: 11, amplitude: 8.5, head: 1.8, speed: 27 };
/**
 * What a trace costs is its frames, far more than what is drawn in them: the browser composes the
 * page again for each. Two samples at a time halve them, and move the line by a pixel and a half.
 */
const FRAME_MS = 2000 / TRACE.speed;
/** Without a move of the pointer or a key for that long, nobody is watching: the traces rest. */
const REST_MS = 30_000;

class Monitor {
  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly line: PulseLine,
    public pulse: Pulse,
    public color: string,
  ) {}

  draw(): void {
    const context = this.canvas.getContext('2d');
    if (!context) return;
    const ratio = Math.min(devicePixelRatio || 1, 3);
    const [width, height] = [TRACE.width * ratio, TRACE.height * ratio];
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const { color } = this;
    const end = TRACE.width - TRACE.head * 2;
    const { samples } = this.line;
    const x = (index: number) => (index * end) / (SAMPLES - 1);
    const y = (value: number) => TRACE.middle - value * TRACE.amplitude;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, TRACE.width, TRACE.height);
    const fade = context.createLinearGradient(0, 0, end, 0);
    fade.addColorStop(0, 'transparent');
    fade.addColorStop(0.25, color);
    context.strokeStyle = fade;
    context.lineJoin = 'round';
    context.lineWidth = 1.4;
    context.beginPath();
    samples.forEach((value, index) => {
      context.lineTo(x(index), y(value));
    });
    context.stroke();
    context.fillStyle = color;
    context.shadowColor = color;
    context.shadowBlur = 4 * ratio;
    context.beginPath();
    context.arc(end, y(samples.at(-1) ?? 0), TRACE.head, 0, 2 * Math.PI);
    context.fill();
    context.shadowBlur = 0;
  }
}

/**
 * One clock for every trace of the page. It runs only while one of them moves on the screen of
 * someone who is there: a hidden tab, a list scrolled away, a page of flat lines or one left open
 * costs nothing. At rest a trace keeps its shape, and a state that changes is always played.
 */
class Monitors {
  private readonly all = new Map<Element, Monitor>();
  private readonly seen = new Set<Monitor>();
  private readonly calm = matchMedia('(prefers-reduced-motion: reduce)');
  private readonly observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const monitor = this.all.get(target);
      if (!monitor) continue;
      if (isIntersecting) this.seen.add(monitor);
      else this.seen.delete(monitor);
      if (isIntersecting) monitor.draw();
    }
    this.wake();
  });
  private clock: ReturnType<typeof setInterval> | undefined;
  private drawnAt = 0;
  private restsAt = 0;

  constructor() {
    document.addEventListener('visibilitychange', () => {
      this.wake();
    });
    this.calm.addEventListener('change', () => {
      // What was being played stops where it is: each trace is drawn whole instead.
      if (this.calm.matches)
        for (const monitor of this.all.values()) {
          monitor.line.fill();
          if (this.seen.has(monitor)) monitor.draw();
        }
      this.wake();
    });
    for (const sign of ['pointermove', 'pointerdown', 'keydown', 'wheel'])
      document.addEventListener(sign, this.stir, { passive: true, capture: true });
  }

  add(canvas: HTMLCanvasElement, { pulse = 'flat', color }: Traced): void {
    // Each starts elsewhere in its beat: a list that beats as one reads as a decoration.
    const line = new PulseLine(pulse, this.all.size * 13);
    this.all.set(canvas, new Monitor(canvas, line, pulse, color));
    this.observer.observe(canvas);
    this.stir();
  }

  change(canvas: HTMLCanvasElement, { pulse = 'flat', color }: Traced): void {
    const monitor = this.all.get(canvas);
    // Pages read their states again and again: the same one is no news, and wakes nothing.
    if (!monitor || (monitor.pulse === pulse && monitor.color === color)) return;
    monitor.pulse = pulse;
    monitor.color = color;
    monitor.line.become(pulse);
    if (this.calm.matches) monitor.line.fill();
    // A flat line is not drawn again by itself, and its color may be new.
    if (this.seen.has(monitor)) monitor.draw();
    this.stir();
  }

  remove(canvas: HTMLCanvasElement): void {
    this.observer.unobserve(canvas);
    const monitor = this.all.get(canvas);
    if (monitor) this.seen.delete(monitor);
    this.all.delete(canvas);
  }

  private get moving(): boolean {
    return (
      performance.now() < this.restsAt &&
      !document.hidden &&
      !this.calm.matches &&
      [...this.seen].some((monitor) => !monitor.line.still)
    );
  }

  private readonly stir = (): void => {
    this.restsAt = performance.now() + REST_MS;
    this.wake();
  };

  private wake(): void {
    if (this.clock !== undefined || !this.moving) return;
    this.drawnAt = performance.now();
    this.clock = setInterval(this.tick, FRAME_MS);
  }

  private readonly tick = (): void => {
    if (!this.moving) {
      clearInterval(this.clock);
      this.clock = undefined;
      return;
    }
    const steps = Math.floor(((performance.now() - this.drawnAt) * TRACE.speed) / 1000);
    if (steps < 1) return;
    this.drawnAt += (steps * 1000) / TRACE.speed;
    for (const monitor of this.seen) {
      if (monitor.line.still) continue;
      monitor.line.advance(Math.min(steps, SAMPLES));
      monitor.draw();
    }
  };
}

let monitors: Monitors | undefined;
/** None where nothing says what is on the screen, as in unit tests: nothing is drawn there. */
const monitorsOf = (): Monitors | undefined =>
  typeof IntersectionObserver === 'undefined' ? undefined : (monitors ??= new Monitors());

/**
 * The state of something that runs, as a heart monitor shows it: it beats while that answers, and
 * goes flat when it stops. What does not run has no pulse: a dot. Decorative: the state is always
 * written next to it.
 */
@Component({
  selector: 'sk-pulse',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (status().pulse) {
      <canvas #trace class="block h-4 w-[42px]" aria-hidden="true"></canvas>
    } @else {
      <span class="dot" [style.background]="status().color"></span>
    }
  `,
  host: {
    class: 'inline-flex shrink-0 items-center justify-end',
    '[class.w-[42px]]': 'column()',
    '[attr.data-pulse]': 'status().pulse',
  },
})
export class PulseTrace {
  readonly status = input.required<Traced>();
  /** In a list, a dot takes the room of a trace, so that the states line up. */
  readonly column = input(false, { transform: booleanAttribute });
  private readonly trace = viewChild<ElementRef<HTMLCanvasElement>>('trace');
  private readonly canvas = computed(() => this.trace()?.nativeElement);

  constructor() {
    effect((onCleanup) => {
      const canvas = this.canvas();
      if (!canvas) return;
      monitorsOf()?.add(canvas, untracked(this.status));
      onCleanup(() => {
        monitorsOf()?.remove(canvas);
      });
    });
    effect(() => {
      const [canvas, status] = [this.canvas(), this.status()];
      if (canvas) monitorsOf()?.change(canvas, status);
    });
  }
}
