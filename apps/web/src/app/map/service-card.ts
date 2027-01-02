import {
  booleanAttribute,
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AMBER, GREY, type Status } from '../dashboard/format';
import { Icon } from '../shell/icon';
import { Brand } from '../ui/brand';
import { I18n, T } from '../ui/i18n';
import { PulseTrace } from '../ui/pulse';

import { type Health, type Service, VISITORS } from './map-model';
import { type Measure } from './measures';
import { type ServiceLoss } from './server-loss-view';

/** Why an application has no chart, when its state says it. */
const QUIET: Partial<Readonly<Record<Health, string>>> = {
  down: 'None of its replicas runs.',
  off: 'Someone stopped it: nothing runs.',
  maintenance: 'Visitors see the maintenance page.',
  never: 'Deploy it to see it here.',
  unknown: 'Its servers have not looked at it yet.',
};

/** The CPU of a container, in hundredths of a core as Docker counts it. */
export function cpuText(cores: number, i18n: Pick<I18n, 'number'>): string {
  const share = cores * 100;
  return share > 0 && share < 1 ? '< 1 %' : `${i18n.number(share)} %`;
}
/** Requests a second with a decimal while there are few, or those of a minute. */
export function rateText(rate: number, i18n: Pick<I18n, 'number' | 't'>): string {
  if (rate === 0) return i18n.t('no request');
  if (rate < 0.1) return i18n.t('{n} req/min', { n: i18n.number(Math.max(1, rate * 60)) });
  return i18n.t('{n} req/s', { n: i18n.number(rate, rate < 10 ? 1 : 0) });
}

/**
 * An application or a database in one card, the same in every view. Its name is the only control,
 * and covers the card: it opens its page, or picks it on the map.
 */
@Component({
  selector: 'sk-service-card',
  imports: [Brand, Icon, PulseTrace, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (addressed() && service().addresses.length) {
      <span class="mb-2.5 flex flex-col gap-1 border-b border-line2 pb-2.5">
        @for (address of service().addresses.slice(0, 3); track address.hostname) {
          <span class="flex items-center gap-2 text-[12.5px] leading-[17px]">
            <sk-icon name="world" class="text-[14px]" [style.color]="visitors().color" />
            <a
              class="relative z-10 min-w-0 truncate hover:underline"
              [style.color]="visitors().color"
              [href]="address.url"
              target="_blank"
              rel="noopener noreferrer"
              >{{ address.hostname }}</a
            >
            @if ($first) {
              <span class="ml-auto shrink-0 font-mono text-[11px] text-fg3">{{ rate() }}</span>
            }
          </span>
        }
        @if (service().addresses.length > 3) {
          <span class="pl-[22px] text-[11.5px] leading-[17px] text-mute">{{
            'and {n} more' | t: { n: service().addresses.length - 3 }
          }}</span>
        }
      </span>
    }
    <span class="flex items-center gap-2.5">
      <span
        class="grid size-[30px] shrink-0 place-items-center rounded-[9px] border border-ctl bg-black"
      >
        @if (service().brand; as brand) {
          <sk-brand [name]="brand" class="size-[17px]" />
        } @else {
          <sk-icon
            [name]="service().kind === 'database' ? 'database' : 'box'"
            class="text-[16px] text-mute"
          />
        }
      </span>
      <span class="min-w-0 flex-1">
        <span class="flex items-center justify-between gap-2.5">
          @if (pickable()) {
            <button
              type="button"
              [class]="name"
              [attr.aria-pressed]="picked()"
              (click)="pick.emit()"
            >
              {{ service().name }}
            </button>
          } @else {
            <a [class]="name" [routerLink]="service().link">{{ service().name }}</a>
          }
          <sk-pulse [status]="status()" />
        </span>
        <span class="flex items-baseline justify-between gap-2.5 text-[11.5px] leading-[15px]">
          @if (!loss() && service().last; as last) {
            <span class="min-w-0 truncate" [style.color]="amber">{{ last | t }}</span>
          } @else {
            <span class="min-w-0 truncate text-mute">{{ service().source }}</span>
          }
          <span class="max-w-[80%] shrink-0 truncate text-[12px]" [style.color]="status().color">{{
            status().label | t
          }}</span>
        </span>
      </span>
    </span>
    @if (loss()?.touched) {
      <span class="mt-2.5 line-clamp-2 text-[12.5px] leading-[17px]">{{ reasons() }}</span>
    } @else if (service().kind === 'database') {
      @if (service().disk; as disk) {
        <span class="mt-[11px] flex items-center gap-2.5 text-[11.5px] leading-[15px] text-fg3">
          <span class="bar flex-1"
            ><span
              [style.width.%]="disk.percent"
              [style.background]="disk.color ?? '#c8c8cf'"
            ></span
          ></span>
          <span [style.color]="disk.color">{{ disk.text.t | t: disk.text.values }}</span>
        </span>
      }
      @if (service().backup; as backup) {
        <span
          class="mt-[9px] flex items-center gap-1.5 text-[12px] leading-4 text-fg3"
          [style.color]="backup.color"
          ><sk-icon
            [name]="backup.safe ? 'shield-check' : 'alert-triangle'"
            class="text-[14px]"
          />{{ backup.text.t | t: backup.text.values }}</span
        >
      }
    } @else if (quiet(); as sentence) {
      <span class="mt-2.5 line-clamp-2 text-[12px] leading-[17px] text-mute">{{
        sentence | t
      }}</span>
    } @else if (measure()?.chart; as chart) {
      <svg
        class="mt-2 block h-[30px] w-full"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        role="img"
        [attr.aria-label]="'CPU over the last hour' | t"
        [style.color]="status().color"
      >
        <path [attr.d]="chart.area" fill="currentColor" opacity="0.1" />
        <path
          [attr.d]="chart.line"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linejoin="round"
          vector-effect="non-scaling-stroke"
        />
      </svg>
    }
    <span
      class="mt-auto flex items-center justify-between gap-2 pt-2 font-mono text-[11px] leading-[14px] text-mute"
    >
      <span class="flex min-w-0 items-center gap-2">
        <sk-icon name="server-2" class="text-[12px]" />
        <span class="truncate">
          @for (server of service().servers; track server.id) {
            @if (server.id === lostServer()) {
              <s class="text-red">{{ server.name }}</s>
            } @else {
              <span class="text-fg3">{{ server.name }}</span>
            }
            {{ ' ' }}
          } @empty {
            {{ 'no server' | t }}
          }
        </span>
      </span>
      <span class="shrink-0">{{ used() }}</span>
    </span>
  `,
  host: {
    class: 'relative flex flex-col rounded-2xl border px-3.5 py-3',
    '[style.border-color]': 'border()',
    '[style.background-color]': 'background()',
  },
})
export class ServiceCard {
  private readonly i18n = inject(I18n);
  readonly service = input.required<Service>();
  readonly measure = input<Measure | undefined>();
  /** What a simulation says of it: it replaces what it does now. */
  readonly loss = input<ServiceLoss | null>(null);
  /** The server that the simulation takes out. */
  readonly lostServer = input<string | null>(null);
  /** Its addresses on the card itself, where the map has no column for them. */
  readonly addressed = input(false, { transform: booleanAttribute });
  /** On the map its name picks it; elsewhere it opens its page. */
  readonly pickable = input(false, { transform: booleanAttribute });
  readonly picked = input(false);
  readonly pick = output();

  protected readonly amber = AMBER;
  protected readonly name =
    'min-w-0 truncate text-left text-[14px] leading-[17px] font-medium after:absolute after:inset-0 after:rounded-2xl focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-rose';
  protected readonly status = computed((): Status => this.loss()?.status ?? this.service().status);
  protected readonly visitors = computed(() => {
    const loss = this.loss();
    if (loss?.stops) return { color: loss.status.color };
    return VISITORS[this.service().health];
  });
  protected readonly quiet = computed(() => {
    const { health, underway, unreachable } = this.service();
    // During a deployment the word says what happens, and the one before it may still serve.
    if (underway) return undefined;
    return unreachable ? 'No server it runs on answers.' : QUIET[health];
  });
  protected readonly reasons = computed(() =>
    (this.loss()?.reasons ?? []).map(({ t, values }) => this.i18n.t(t, values)).join(' · '),
  );
  protected readonly rate = computed(() => {
    const rate = this.measure()?.rate ?? null;
    if (rate === null || this.loss()?.stops) return '';
    return rateText(rate, this.i18n);
  });
  protected readonly used = computed(() => {
    // Offline in the simulation: it would use nothing.
    if (this.loss()?.stops) return '';
    const { memory = null, cpu = null } = this.measure() ?? {};
    return [
      memory === null ? null : this.i18n.size(memory),
      cpu === null ? null : cpuText(cpu, this.i18n),
    ]
      .filter((part) => part !== null)
      .join(' · ');
  });
  private readonly tone = computed(() => this.status().color);
  protected readonly border = computed(() =>
    this.picked()
      ? '#ededef'
      : `color-mix(in oklab, ${this.tone()} ${this.tone() === GREY ? '12' : '34'}%, #17171b)`,
  );
  /** Opaque: links go under a card, never through its words. */
  protected readonly background = computed(
    () => `color-mix(in oklab, ${this.tone()} ${this.tone() === GREY ? '2' : '7'}%, #000)`,
  );
}
