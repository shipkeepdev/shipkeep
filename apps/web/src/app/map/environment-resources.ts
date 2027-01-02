import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { LiveEvents } from '../delivery/live-events';
import { IdentityRequestError } from '../identity/identity-api';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { Count, T } from '../ui/i18n';

import { type EnvironmentMap, MapApi, type ServerLoss } from './map-api';
import { MapCanvas } from './map-canvas';
import { WIDTH } from './map-layout';
import { services, summary } from './map-model';
import { MapPositions, type View } from './map-positions';
import { MapRails } from './map-rails';
import { type Measure, Measures } from './measures';
import { ServerLossPanel } from './server-loss-panel';
import { serverLossView } from './server-loss-view';
import { ServiceCards } from './service-cards';
import { ServiceList } from './service-list';

/** How often the page reads the map again: soon while something is under way. */
const UNDERWAY_MS = 4_000;
const IDLE_MS = 30_000;
/** Several changes come together: one reading shows them all. */
const TOGETHER_MS = 300;

/**
 * What an environment holds (ADR 0045): a map, cards or a list, of one answer of the control
 * plane, and what would stop with one of its servers.
 */
@Component({
  selector: 'sk-environment-resources',
  imports: [Count, Icon, MapCanvas, MapRails, ServerLossPanel, ServiceCards, ServiceList, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (problem(); as text) {
      <div class="alert" role="alert">{{ text | t }}</div>
    } @else if (map() === null) {
      <p role="status" class="card px-[18px] py-3 text-[12.5px] text-mute2">
        {{ 'Loading…' | t }}
      </p>
    } @else if (all().length === 0) {
      <div class="card px-6 py-12 text-center">
        <p class="text-[14px] font-medium">{{ 'Nothing runs here yet.' | t }}</p>
        <p class="mx-auto mt-1.5 max-w-[460px] text-[13px] text-pretty text-mute">
          {{
            'Applications and databases appear here on a map, with what links them, as soon as you add them.'
              | t
          }}
        </p>
      </div>
    } @else {
      <div class="flex items-center justify-between gap-x-5 gap-y-3 max-sm:flex-wrap">
        <div class="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3 max-sm:w-full">
          <div class="seg rounded-[10px] max-sm:w-full" role="group" [attr.aria-label]="'View' | t">
            @for (choice of views; track choice.view) {
              <button
                type="button"
                class="flex h-[30px] items-center justify-center gap-1.5 px-3 text-[12.5px] text-mute aria-pressed:text-fg max-sm:flex-1"
                [attr.aria-pressed]="view() === choice.view"
                (click)="look(choice.view)"
              >
                <sk-icon [name]="choice.icon" class="text-[14px]" />{{ choice.label | t }}
              </button>
            }
          </div>
          <p class="text-[13px] text-fg2" role="status">
            @if (losing()) {
              {{ 'Simulation: nothing is stopped' | t }}
            } @else {
              @for (part of parts(); track part.other) {
                <span [style.color]="part.color">{{ part.n | count: part.one : part.other }}</span
                >{{ $last ? '' : ', ' }}
              }
            }
          </p>
        </div>
        @if (servers().length) {
          <button
            type="button"
            class="btn shrink-0 max-sm:w-full"
            [class.btn-danger]="losing()"
            [class.text-[13px]]="losing()"
            [attr.aria-pressed]="losing() !== null"
            (click)="toggle()"
          >
            <sk-icon name="alert-triangle" />{{
              (losing() ? 'Leave the simulation' : 'What if a server fails?') | t
            }}
          </button>
        }
      </div>
      @if (map()?.truncated) {
        <p class="note">
          <sk-icon name="info-circle" />{{
            'This environment holds more than a map shows: only its first 200 applications and 200 databases, by name, are here.'
              | t
          }}
        </p>
      }
      @if (losing(); as lost) {
        <div
          class="flex flex-wrap items-center gap-x-2.5 gap-y-2 rounded-2xl border border-line px-5 py-2.5 text-[14px]"
        >
          {{ 'If' | t }}
          <div
            class="seg flex-wrap rounded-[10px] border-[rgb(255_92_92/45%)] font-mono"
            role="group"
            [attr.aria-label]="'The server that fails' | t"
          >
            @for (server of servers(); track server.id) {
              <button
                type="button"
                class="h-7 px-3 text-[12.5px] text-mute aria-pressed:text-fg"
                [attr.aria-pressed]="server.id === lost"
                (click)="lose(server.id)"
              >
                {{ server.name }}
              </button>
            }
          </div>
          {{ 'fails,' | t }}
          <span role="status" class="font-medium">
            @if (refusal(); as text) {
              <span class="text-rose">{{ text | t }}</span>
            } @else if (loss(); as after) {
              @if (after.stopped) {
                <span class="text-red">{{
                  after.stopped
                    | count
                      : '{n} address out of {total} no longer answers'
                      : '{n} addresses out of {total} no longer answer'
                      : { total: after.answering }
                }}</span>
              } @else if (after.answering) {
                <span class="text-green">{{ 'every address still answers' | t }}</span>
              }
            } @else {
              <span class="font-normal text-mute">{{ 'Working it out…' | t }}</span>
            }
          </span>
        </div>
      }
      <div>
        @switch (view()) {
          @case ('map') {
            @if (room() === null) {
              <!-- Measured before the first frame is drawn: nothing flashes. -->
            } @else if (wide()) {
              <sk-map-canvas
                [environmentId]="environment().environmentId"
                [services]="all()"
                [servers]="servers()"
                [measures]="shown()"
                [loss]="loss()"
                [lostServer]="losing()"
                [room]="room() ?? 0"
              />
            } @else {
              <sk-map-rails
                [services]="all()"
                [measures]="shown()"
                [loss]="loss()"
                [lostServer]="losing()"
              />
            }
          }
          @case ('cards') {
            <sk-service-cards
              [services]="all()"
              [servers]="servers()"
              [measures]="shown()"
              [loss]="loss()"
              [lostServer]="losing()"
            />
          }
          @case ('list') {
            <sk-service-list [services]="all()" [measures]="shown()" [loss]="loss()" />
          }
        }
      </div>
      @if (loss(); as after) {
        <sk-server-loss-panel
          class="overflow-hidden rounded-2xl border border-line"
          [view]="after"
        />
      }
      @if (view() === 'map') {
        <p class="text-[12px] text-pretty text-mute">
          {{
            'The map comes from the configurations and from what runs. What is outside Shipkeep is not on it.'
              | t
          }}
        </p>
      }
    }
  `,
  host: { class: 'flex flex-col gap-3.5' },
})
export class EnvironmentResources {
  private readonly api = inject(MapApi);
  private readonly measuring = inject(Measures);
  private readonly events = inject(LiveEvents);
  private readonly positions = inject(MapPositions);
  private readonly document = inject(DOCUMENT);
  readonly environment = input.required<EnvironmentRef>();

  protected readonly views: readonly {
    readonly view: View;
    readonly label: string;
    readonly icon: IconName;
  }[] = [
    { view: 'map', label: 'Map', icon: 'route' },
    { view: 'cards', label: 'Cards', icon: 'apps' },
    { view: 'list', label: 'List', icon: 'menu-2' },
  ];
  protected readonly view = signal<View>(this.positions.view());
  protected readonly map = signal<EnvironmentMap | null>(null);
  protected readonly problem = signal<string | null>(null);
  private readonly measures = signal<ReadonlyMap<string, Measure>>(new Map());
  /** The width of the page here, null until it is measured. */
  protected readonly room = signal<number | null>(null);
  protected readonly wide = computed(() => (this.room() ?? 0) >= WIDTH.least + 24);

  protected readonly all = computed(() => {
    const map = this.map();
    // The ages it holds are those of the moment it was read.
    return map ? services(map, untracked(this.environment)) : [];
  });
  protected readonly servers = computed(() => this.map()?.servers ?? []);
  protected readonly parts = computed(() => summary(this.all()));
  private readonly underway = computed(() => this.all().some((one) => one.underway));

  /** The server of the simulation, null outside of one. */
  protected readonly losing = signal<string | null>(null);
  private readonly answer = signal<ServerLoss | null>(null);
  protected readonly refusal = signal<string | null>(null);
  protected readonly loss = computed(() => {
    const answer = this.answer();
    return answer && serverLossView(answer, this.all());
  });

  /** The services with processes to measure: a change of state among them asks again, not a reading. */
  private readonly measured = computed(
    () =>
      this.all()
        .filter(({ runs }) => runs)
        .map(({ id, kind }) => ({ id, kind })),
    { equal: (a, b) => a.length === b.length && a.every(({ id }, index) => id === b[index].id) },
  );
  /** What was measured of them: of one that stopped since, nothing is left to show. */
  protected readonly shown = computed((): ReadonlyMap<string, Measure> => {
    const measures = this.measures();
    return new Map(
      this.measured().flatMap(({ id }) => {
        const measure = measures.get(id);
        return measure ? [[id, measure]] : [];
      }),
    );
  });
  /** Moves after each reading, failed ones included: the next one is set from there. */
  private readonly read = signal(0);
  /** The reading under way, and whether something changed since it was asked. */
  #reading: { readonly environment: EnvironmentRef; changed: boolean } | null = null;
  #questions = 0;

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    const destroyRef = inject(DestroyRef);
    if (typeof ResizeObserver === 'undefined') this.room.set(WIDTH.full);
    else {
      const observer = new ResizeObserver(([entry]) => {
        // Hidden behind another tab it has no width: what it had stays true.
        if (entry.contentRect.width > 0) this.room.set(Math.floor(entry.contentRect.width));
      });
      observer.observe(host);
      destroyRef.onDestroy(() => {
        observer.disconnect();
      });
    }
    effect((onCleanup) => {
      const environment = this.environment();
      // Nothing of the environment before stays, and no late answer about it lands here.
      untracked(() => {
        this.map.set(null);
        this.problem.set(null);
        this.measures.set(new Map());
        this.leave();
        this.#reading = null;
        void this.load(environment);
      });
      let soon: ReturnType<typeof setTimeout> | undefined;
      const again = () => {
        clearTimeout(soon);
        // Nobody looks: it is read when someone comes back.
        if (this.document.hidden) return;
        soon = setTimeout(() => void this.load(environment), TOGETHER_MS);
      };
      const live = this.events.connect(environment, again, again);
      this.document.addEventListener('visibilitychange', again);
      onCleanup(() => {
        clearTimeout(soon);
        live?.close();
        this.document.removeEventListener('visibilitychange', again);
      });
    });
    effect((onCleanup) => {
      // Followed too: a reading set for another environment would take the place of this one's.
      const environment = this.environment();
      if (this.read() === 0) return;
      const timer = setTimeout(
        () => {
          // Nobody looks: the page reads it again when someone comes back.
          if (this.document.hidden) this.read.update((n) => n + 1);
          else void this.load(environment);
        },
        this.underway() ? UNDERWAY_MS : IDLE_MS,
      );
      onCleanup(() => {
        clearTimeout(timer);
      });
    });
    effect((onCleanup) => {
      const measured = this.measured();
      if (!measured.length) return;
      onCleanup(
        this.measuring.follow(untracked(this.environment), measured, (id, measure) => {
          this.measures.update((all) => new Map(all).set(id, measure));
        }),
      );
    });
    destroyRef.onDestroy(() => {
      this.#reading = null;
      this.#questions++;
    });
  }

  /**
   * What is shown stays until a reading succeeds: only a first one that fails is a problem. One at a
   * time: what changes meanwhile is read once more after it, so changes that never stop hide nothing.
   */
  private async load(environment: EnvironmentRef): Promise<void> {
    if (this.#reading?.environment === environment) {
      this.#reading.changed = true;
      return;
    }
    const reading = { environment, changed: false };
    this.#reading = reading;
    try {
      const map = await this.api.map(environment);
      if (this.#reading !== reading) return;
      this.map.set(map);
      this.problem.set(null);
      if (this.losing() && !map.servers.some(({ id }) => id === this.losing())) this.leave();
    } catch (error: unknown) {
      if (this.#reading !== reading) return;
      if (this.map() === null)
        this.problem.set(
          error instanceof IdentityRequestError ? error.message : 'This list could not be loaded.',
        );
    }
    this.#reading = null;
    this.read.update((n) => n + 1);
    if (reading.changed) void this.load(environment);
  }

  protected look(view: View): void {
    this.view.set(view);
    this.positions.keepView(view);
  }

  /** It starts with the one that holds the most, of those that still answer. */
  protected toggle(): void {
    if (this.losing()) {
      this.leave();
      return;
    }
    const holds = ({ id }: { readonly id: string }) =>
      this.all().filter(({ servers }) => servers.some((one) => one.id === id)).length;
    const gone = ({ status }: { readonly status: string }) => Number(status === 'down');
    const first = [...this.servers()]
      .sort((a, b) => gone(a) - gone(b) || holds(b) - holds(a))
      .at(0);
    if (first) this.lose(first.id);
  }
  private leave(): void {
    this.#questions++;
    this.losing.set(null);
    this.answer.set(null);
    this.refusal.set(null);
  }
  protected lose(server: string): void {
    const question = ++this.#questions;
    this.losing.set(server);
    this.answer.set(null);
    this.refusal.set(null);
    this.api.without(this.environment(), server).then(
      (answer) => {
        if (question === this.#questions) this.answer.set(answer);
      },
      (error: unknown) => {
        if (question !== this.#questions) return;
        const status = error instanceof IdentityRequestError ? error.status : 0;
        this.refusal.set(
          status === 403 || status === 404
            ? 'Only those who can deploy here can simulate it.'
            : error instanceof IdentityRequestError
              ? error.message
              : 'This request could not be completed. Try again shortly.',
        );
      },
    );
  }
}
