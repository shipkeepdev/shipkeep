import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  DOCUMENT,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';

import { GREEN, RED } from '../dashboard/format';
import { Icon } from '../shell/icon';
import { Count, I18n, T } from '../ui/i18n';
import { ScrollRegion } from '../ui/scroll-region';

import { type MapServer } from './map-api';
import {
  addressId,
  arrange,
  bottomOf,
  type Box,
  columns,
  curve,
  curves,
  NAMES,
  nudge,
  type Point,
  settle,
  WIDTH,
} from './map-layout';
import { around, type Service, VISITORS } from './map-model';
import { MapPositions } from './map-positions';
import { type Measure } from './measures';
import { type LossView } from './server-loss-view';
import { rateText, ServiceCard } from './service-card';
import { ServicePanel } from './service-panel';

/** A link as the page draws it. */
interface Line {
  readonly key: string;
  readonly path: string;
  readonly ends: readonly Point[];
  readonly color: string;
  readonly dim: boolean;
  readonly broken: boolean;
  /** The width of the measured traffic, 0 for a link that only the configuration states. */
  readonly traffic: number;
  readonly label: { readonly text: string; readonly at: Point; readonly beside: boolean } | null;
}

/** The background on each side of the map. */
const MARGIN = 28;
/** A press that moves less than that is a click. */
const SLACK = 5;
const LINK = '#5a5a63';
const LIT = '#ededef';
/** What a letter of a label takes, and what is around it. */
const label = (text: string) => text.length * 6.8 + 22;

/** The services of an environment on a map: who visits, what runs, and where the data is. */
@Component({
  selector: 'sk-map-canvas',
  imports: [Count, Icon, ScrollRegion, ServiceCard, ServicePanel, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (lostServer() === null) {
      <div
        class="flex min-h-[52px] flex-wrap items-center justify-between gap-x-5 gap-y-2.5 border-b border-line2 px-5 py-2"
      >
        <div
          class="flex flex-wrap items-center gap-2"
          role="group"
          [attr.aria-label]="'Show what a server holds' | t"
        >
          @for (server of held(); track server.id) {
            <button
              type="button"
              class="flex h-8 items-center gap-2 rounded-full border border-ctl px-3 text-[12.5px] text-fg3 transition-colors hover:bg-hover aria-pressed:border-fg"
              [attr.aria-pressed]="server.id === marked()"
              (click)="show(server.id)"
            >
              <sk-icon
                name="server-2"
                class="text-[14px]"
                [style.color]="server.answers ? green : red"
              />
              <span class="font-mono text-fg">{{ server.name }}</span>
              @if (server.answers) {
                {{ server.n | count: '{n} service' : '{n} services' }}
              } @else {
                {{ 'does not answer' | t }}
              }
            </button>
          }
        </div>
        <div class="flex flex-wrap items-center gap-x-[18px] gap-y-1.5 text-[12px] text-mute">
          @if (traffic()) {
            <span class="flex items-center gap-2"
              ><svg width="26" height="6" aria-hidden="true">
                <path
                  d="M2 3h22"
                  [attr.stroke]="green"
                  stroke-width="2.5"
                  stroke-linecap="round"
                  stroke-dasharray="0.1 7"
                /></svg
              >{{ 'measured requests' | t }}</span
            >
          }
          @if (linked()) {
            <span class="flex items-center gap-2"
              ><svg width="26" height="6" aria-hidden="true">
                <path d="M0 3h26" stroke="#5a5a63" stroke-width="1.5" /></svg
              >{{ 'link stated in a configuration' | t }}</span
            >
          }
          @if (moved().size) {
            <button type="button" class="btn btn-xs rounded-full" (click)="tidy()">
              <sk-icon name="layout-dashboard" />{{ 'Tidy up' | t }}
            </button>
          }
        </div>
      </div>
    }
    <div class="canvas overflow-x-auto" [skScrollRegion]="'Map of the environment' | t">
      <div class="relative mx-auto" [style.width.px]="width()" [style.height.px]="height()">
        @if (addressed()) {
          <span class="absolute top-5 left-0 text-[12px] text-mute">{{ 'Your visitors' | t }}</span>
        }
        @for (title of titles(); track title.text) {
          <span class="absolute top-5 text-[12px] text-mute" [style.left.px]="title.x">{{
            title.text | t
          }}</span>
        }
        <svg
          class="pointer-events-none absolute inset-0 overflow-visible"
          [attr.width]="width()"
          [attr.height]="height()"
          aria-hidden="true"
        >
          @for (line of lines(); track line.key) {
            <g [attr.stroke]="line.color" fill="none" [attr.opacity]="line.dim ? 0.25 : 1">
              @if (line.traffic) {
                <path [attr.d]="line.path" [attr.stroke-width]="line.traffic" opacity="0.2" />
                <path [attr.d]="line.path" class="flow" stroke-width="3" stroke-linecap="round" />
              } @else {
                <path
                  [attr.d]="line.path"
                  stroke-width="1.5"
                  [attr.stroke-dasharray]="line.broken ? '4 6' : null"
                />
              }
              @for (end of line.ends; track $index) {
                <circle
                  [attr.cx]="end.x"
                  [attr.cy]="end.y"
                  r="3"
                  stroke="none"
                  [attr.fill]="line.color"
                />
              }
            </g>
          }
        </svg>
        @for (line of lines(); track line.key) {
          @if (line.label; as label) {
            <span
              class="pointer-events-none absolute z-[1] -translate-y-1/2 rounded-full border border-line bg-black px-2.5 font-mono text-[11px] leading-5 whitespace-nowrap text-fg2"
              [class.-translate-x-1/2]="!label.beside"
              [class.brightness-[.35]]="line.dim"
              [style.left.px]="label.at.x"
              [style.top.px]="label.at.y"
              >{{ label.text }}</span
            >
          }
        }
        @for (one of addresses(); track one.id) {
          <div
            class="card-in absolute flex items-center gap-2.5 rounded-[14px] border border-ctl bg-black px-3"
            [class.dim]="one.dim"
            [class.lifted]="drag()?.id === one.id"
            [style.left.px]="one.box.x"
            [style.top.px]="one.box.y"
            [style.width.px]="one.box.w"
            [style.height.px]="one.box.h"
            [style.border-color]="one.stops ? one.color : null"
            (pointerdown)="press($event, one.id)"
          >
            <sk-icon name="world" class="text-[17px]" [style.color]="one.color" />
            <span class="min-w-0">
              @for (address of one.names; track address.hostname) {
                <a
                  class="block truncate text-[13px] leading-[17px] hover:underline"
                  [href]="address.url"
                  [title]="address.hostname"
                  target="_blank"
                  rel="noopener noreferrer"
                  draggable="false"
                  (click)="followed($event)"
                  >{{ address.hostname }}</a
                >
              }
              @if (one.more) {
                <span class="block text-[11.5px] leading-[17px] text-mute">{{
                  'and {n} more' | t: { n: one.more }
                }}</span>
              }
              <span class="block text-[11.5px] leading-[15px]" [style.color]="one.color">{{
                one.label | t
              }}</span>
            </span>
          </div>
        }
        @for (one of cards(); track one.service.id) {
          <sk-service-card
            class="card-in absolute!"
            [class.dim]="one.dim"
            [class.lifted]="drag()?.id === one.service.id"
            [style.left.px]="one.box.x"
            [style.top.px]="one.box.y"
            [style.width.px]="one.box.w"
            [style.height.px]="one.box.h"
            [service]="one.service"
            [measure]="measures().get(one.service.id)"
            [loss]="loss()?.services?.get(one.service.id) ?? null"
            [lostServer]="lostServer()"
            pickable
            [picked]="one.service.id === chosen()?.id"
            (pick)="pick(one.service.id)"
            (pointerdown)="press($event, one.service.id)"
          />
        }
      </div>
    </div>
    @if (chosen(); as service) {
      <sk-service-panel [service]="service" (step)="move(service.id, $event)" />
    }
  `,
  styles: `
    .canvas {
      background-image: radial-gradient(#1a1a1d 1px, transparent 1px);
      background-size: 22px 22px;
      background-position: 11px 11px;
    }
    .card-in {
      cursor: grab;
      user-select: none;
      transition:
        filter 160ms,
        border-color 160ms;
    }
    /* Darker and not see-through: a link behind a card stays behind it. */
    .dim {
      filter: brightness(0.42);
    }
    .dim:hover,
    .dim:focus-within {
      filter: none;
    }
    .lifted {
      z-index: 2;
      cursor: grabbing;
      box-shadow: 0 18px 40px rgb(0 0 0 / 75%);
    }
    /* Requests go towards the application, while someone looks at the map. */
    .flow {
      stroke-dasharray: 0.1 14;
    }
    @media (prefers-reduced-motion: no-preference) {
      :host(:hover) .flow {
        animation: flow 1.2s steps(14) infinite;
      }
    }
    @keyframes flow {
      to {
        stroke-dashoffset: -14.1;
      }
    }
  `,
  host: {
    class: 'block overflow-hidden rounded-2xl border border-line bg-black',
    '(click)': 'leave($event)',
    '(keydown.escape)': 'picked.set(null)',
  },
})
export class MapCanvas {
  private readonly i18n = inject(I18n);
  private readonly document = inject(DOCUMENT);
  private readonly positions = inject(MapPositions);
  readonly environmentId = input.required<string>();
  readonly services = input.required<readonly Service[]>();
  readonly servers = input.required<readonly MapServer[]>();
  readonly measures = input.required<ReadonlyMap<string, Measure>>();
  readonly loss = input<LossView | null>(null);
  readonly lostServer = input<string | null>(null);
  /** The room there is, in pixels. */
  readonly room = input.required<number>();

  protected readonly green = GREEN;
  protected readonly red = RED;
  protected readonly picked = signal<string | null>(null);
  /** The server whose services are lit. */
  protected readonly marked = signal<string | null>(null);
  protected readonly moved = linkedSignal(() => this.positions.of(this.environmentId()));
  protected readonly drag = signal<{ readonly id: string; readonly box: Box } | null>(null);
  /** A card was just dropped: the click that ends the drag is not one. */
  private dropped = false;
  private release: (() => void) | undefined;

  protected readonly width = computed(() =>
    Math.round(Math.min(WIDTH.full, Math.max(WIDTH.least, this.room() - 2 * MARGIN))),
  );
  private readonly home = computed(() => columns(this.services(), this.width()));
  private readonly settled = computed(() => arrange(this.home(), this.moved(), this.width()));
  private readonly boxes = computed(() => {
    const drag = this.drag();
    return drag ? new Map(this.settled()).set(drag.id, drag.box) : this.settled();
  });
  protected readonly height = computed(() => bottomOf(this.boxes().values()));
  protected readonly addressed = computed(() =>
    this.services().some(({ addresses }) => addresses.length > 0),
  );
  /** A title stands over its column, and leaves with the last card that does. */
  protected readonly titles = computed(() =>
    (['application', 'database'] as const).flatMap((kind) => {
      const left = this.services()
        .filter((one) => one.kind === kind)
        .map(({ id }) => this.home().get(id)?.x ?? 0);
      const text = kind === 'application' ? 'Applications' : 'Data';
      return left.length ? [{ text, x: Math.min(...left) }] : [];
    }),
  );
  protected readonly held = computed(() =>
    this.servers().map(({ id, name, status }) => ({
      id,
      name,
      answers: status !== 'down',
      n: this.services().filter(({ servers }) => servers.some((one) => one.id === id)).length,
    })),
  );
  protected readonly chosen = computed(() =>
    this.lostServer() !== null ? undefined : this.services().find(({ id }) => id === this.picked()),
  );
  /** The services to look at, null when it is all of them. */
  private readonly lit = computed((): ReadonlySet<string> | null => {
    const loss = this.loss();
    if (loss) {
      const touched = [...loss.services].filter(([, one]) => one.touched).map(([id]) => id);
      return new Set(touched);
    }
    const chosen = this.chosen();
    if (chosen) return around(chosen);
    const server = this.marked();
    if (!server) return null;
    return new Set(
      this.services()
        .filter(({ servers }) => servers.some(({ id }) => id === server))
        .map(({ id }) => id),
    );
  });
  private readonly dimmed = (id: string): boolean => {
    const lit = this.lit();
    return lit !== null && !lit.has(id);
  };

  protected readonly cards = computed(() =>
    this.services().flatMap((service) => {
      const box = this.boxes().get(service.id);
      return box ? [{ service, box, dim: this.dimmed(service.id) }] : [];
    }),
  );
  protected readonly addresses = computed(() =>
    this.services().flatMap((service) => {
      const id = addressId(service.id);
      const box = this.boxes().get(id);
      if (!box) return [];
      const stops = this.loss()?.services.get(service.id)?.stops ?? false;
      const now = VISITORS[service.health];
      return [
        {
          id,
          box,
          names: service.addresses.slice(0, NAMES),
          more: Math.max(0, service.addresses.length - NAMES),
          stops,
          ...(stops ? { label: 'no longer answers', color: RED } : now),
          dim: this.chosen() ? this.picked() !== service.id : this.dimmed(service.id),
        },
      ];
    }),
  );
  protected readonly traffic = computed(() => this.lines().some(({ traffic }) => traffic > 0));
  protected readonly linked = computed(() => this.services().some(({ uses }) => uses.length > 0));
  /** What does not run, now or in the simulation: the links to it and from it are cut. */
  private readonly cut = computed((): ReadonlySet<string> => {
    const loss = this.loss();
    return new Set(
      this.services()
        .filter(({ id, health }) => (loss ? loss.services.get(id)?.stops : health === 'down'))
        .map(({ id }) => id),
    );
  });

  protected readonly lines = computed((): readonly Line[] => [...this.visits(), ...this.uses()]);

  /** From the addresses to their application: as wide as the requests that were measured. */
  private visits(): readonly Line[] {
    const boxes = this.boxes();
    return this.services().flatMap((service): Line[] => {
      const [from, to] = [boxes.get(addressId(service.id)), boxes.get(service.id)];
      if (!from || !to) return [];
      const { path, ends, middle, room, loop } = curve(from, to);
      const broken = this.cut().has(service.id);
      const { rate = null, seconds = null } = this.measures().get(service.id) ?? {};
      const measured = !broken && rate !== null && rate > 0;
      const short = rate === null || broken ? '' : rateText(rate, this.i18n);
      const long =
        measured && seconds !== null
          ? `${short} · ${this.i18n.number(Math.max(1, seconds * 1000))} ms`
          : short;
      const text = [long, short].find((one) => one && label(one) + 16 < room);
      return [
        {
          key: addressId(service.id),
          path,
          ends,
          color: broken ? RED : measured ? GREEN : LINK,
          dim: this.chosen() ? this.picked() !== service.id : this.dimmed(service.id),
          broken,
          traffic: measured ? Math.min(11, 3 + Math.log2(1 + rate) * 1.5) : 0,
          label: text ? { text, at: middle, beside: loop } : null,
        },
      ];
    });
  }

  /** From an application to what its configuration names. */
  private uses(): readonly Line[] {
    const links = this.services().flatMap(({ id, uses }) =>
      uses.map((to) => ({ from: id, to: to.id, variables: to.variables })),
    );
    const drawn = curves(links, this.boxes());
    const [chosen, cut] = [this.chosen(), this.cut()];
    return links.flatMap(({ from, to, variables }, index): Line[] => {
      const line = drawn[index];
      if (!line) return [];
      const broken = cut.has(from) || cut.has(to);
      const hot = chosen !== undefined && (chosen.id === from || chosen.id === to);
      const { path, ends, middle, room, loop } = line;
      const text =
        variables.length > 1 ? `${variables[0]} +${String(variables.length - 1)}` : variables[0];
      return [
        {
          key: `${from} ${to}`,
          path,
          ends,
          color: broken ? RED : hot ? LIT : LINK,
          dim: chosen ? !hot : this.dimmed(from) || this.dimmed(to),
          broken,
          traffic: 0,
          label: hot && text && label(text) + 12 < room ? { text, at: middle, beside: loop } : null,
        },
      ];
    });
  }

  constructor() {
    inject(DestroyRef).onDestroy(() => this.release?.());
    // Another environment, or a service that is gone: nothing of it stays chosen.
    effect(() => {
      const ids = new Set(this.services().map(({ id }) => id));
      const servers = new Set(this.servers().map(({ id }) => id));
      untracked(() => {
        if (!ids.has(this.picked() ?? '')) this.picked.set(null);
        if (!servers.has(this.marked() ?? '')) this.marked.set(null);
      });
    });
  }

  protected pick(id: string): void {
    if (this.dropped) return;
    this.marked.set(null);
    this.picked.update((picked) => (picked === id ? null : id));
  }
  protected show(server: string): void {
    this.picked.set(null);
    this.marked.update((shown) => (shown === server ? null : server));
  }
  /** A click beside the cards: nothing is chosen any more. */
  protected leave(event: MouseEvent): void {
    const target = event.target as Element;
    if (this.dropped || !target.closest('.canvas') || target.closest('.card-in')) return;
    this.picked.set(null);
    this.marked.set(null);
  }
  /** The link of an address is followed, unless its card was being moved. */
  protected followed(event: MouseEvent): void {
    if (this.dropped) event.preventDefault();
  }
  protected tidy(): void {
    this.keep(new Map());
  }

  /** One press of an arrow: the way to move a card without dragging it. */
  protected move(id: string, direction: readonly [number, number]): void {
    const box = this.settled().get(id);
    const next = box && nudge(box, direction, this.others(id), this.width());
    // At the border it stays where it is, and nobody has moved it.
    if (next && next !== box) this.place(id, next);
  }

  protected press(event: PointerEvent, id: string): void {
    const box = this.settled().get(id);
    // A finger scrolls the page: cards move with a mouse, a pen, or the arrows of the panel.
    if (!box || event.button !== 0 || event.pointerType === 'touch') return;
    const view = this.document.defaultView;
    if (!view) return;
    this.release?.();
    const [x, y] = [event.clientX, event.clientY];
    const moved = (at: PointerEvent) => {
      const [dx, dy] = [at.clientX - x, at.clientY - y];
      if (!this.drag() && Math.hypot(dx, dy) < SLACK) return;
      this.drag.set({
        id,
        box: {
          ...box,
          x: Math.max(0, Math.min(this.width() - box.w, box.x + dx)),
          y: Math.max(0, box.y + dy),
        },
      });
    };
    const stop = () => {
      view.removeEventListener('pointermove', moved);
      view.removeEventListener('pointerup', drop);
      view.removeEventListener('pointercancel', stop);
      this.drag.set(null);
      this.release = undefined;
    };
    const drop = () => {
      const drag = this.drag();
      stop();
      if (!drag) return;
      this.dropped = true;
      setTimeout(() => {
        this.dropped = false;
      });
      this.place(id, settle(drag.box, this.others(id), this.width()));
    };
    view.addEventListener('pointermove', moved);
    view.addEventListener('pointerup', drop);
    view.addEventListener('pointercancel', stop);
    this.release = stop;
  }

  private others(id: string): readonly Box[] {
    return [...this.settled()].filter(([one]) => one !== id).map(([, box]) => box);
  }
  private place(id: string, { x, y }: Point): void {
    // The last one moved is placed last: it makes way for those that were moved before it.
    const moved = new Map(this.moved());
    moved.delete(id);
    this.keep(moved.set(id, { x, y }));
  }
  private keep(moved: ReadonlyMap<string, Point>): void {
    this.moved.set(moved);
    this.positions.keep(this.environmentId(), moved);
  }
}
