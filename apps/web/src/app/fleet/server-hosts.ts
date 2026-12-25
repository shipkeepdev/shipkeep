import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { T } from '../ui/i18n';

/** A provider whose API takes no first-boot script: its owner orders there, then runs the command. */
export type GuidedHost = 'enzonic' | 'ishosting';
/** Where a server can be created. Shipkeep orders it at Hetzner by itself (ADR 0044). */
export type ServerHost = 'hetzner' | GuidedHost;

interface Guide {
  readonly name: string;
  readonly site: string;
  /** What to choose there, for the server to run Shipkeep and be reached. */
  readonly order: string;
  /** How to get into the server. */
  readonly enter: string;
}
const GUIDES: Readonly<Record<GuidedHost, Guide>> = {
  enzonic: {
    name: 'Enzonic',
    site: 'https://vps.enzonic.com/',
    order:
      'Ubuntu 24.04, 4 GB of memory, and a dedicated IPv4. On the shared address, visitors cannot reach your applications.',
    enter: 'The Terminal tab of the server opens one in your browser.',
  },
  ishosting: {
    name: 'is*hosting',
    site: 'https://ishosting.com/en/vps',
    order:
      'Ubuntu 24.04 without a control panel, 4 GB of memory, and an IPv4 address. Without it, visitors cannot reach your applications.',
    enter: 'Its address, its user and its password are in your client area.',
  },
};
/** What each one offers changes: the documentation says it, never the software. */
const OFFERS = 'https://docs.shipkeep.dev/guides/create-a-server-at-a-partner/';

export function isHost(place: string): place is ServerHost {
  return place === 'hetzner' || place in GUIDES;
}
export function isGuided(place: string): place is GuidedHost {
  return place in GUIDES;
}

/** The choice of a provider, with who orders the server there. */
@Component({
  selector: 'sk-server-hosts',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-2" role="radiogroup" [attr.aria-label]="'Provider' | t">
      <div class="grid grid-cols-3 gap-2.5 max-md:grid-cols-1">
        @for (one of hosts; track one.key) {
          <label
            class="flex min-w-0 cursor-pointer items-start gap-3 rounded-xl border px-4 py-3 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-rose"
            [class]="host() === one.key ? 'border-fg bg-sel' : 'border-ctl hover:border-ctl2'"
          >
            <input
              type="radio"
              class="sr-only"
              name="server-host"
              [value]="one.key"
              [checked]="host() === one.key"
              (change)="chosen.emit(one.key)"
            />
            <span
              class="mt-[3px] grid size-[16px] shrink-0 place-items-center rounded-full border"
              [class]="host() === one.key ? 'border-paper' : 'border-ctl2'"
              aria-hidden="true"
            >
              @if (host() === one.key) {
                <span class="size-[8px] rounded-full bg-paper"></span>
              }
            </span>
            <span class="min-w-0">
              <span class="block text-[13.5px] text-fg">{{ one.name }}</span>
              <span class="block text-[12px] leading-[1.5] text-mute">{{ one.how | t }}</span>
            </span>
          </label>
        }
      </div>
      <p class="m-0 text-[12px] leading-[1.5] text-mute">
        {{
          'Enzonic and is*hosting sponsor Shipkeep. Any other host works too: see “Another provider”.'
            | t
        }}
      </p>
    </div>
  `,
})
export class ServerHosts {
  readonly host = input.required<ServerHost>();
  readonly chosen = output<ServerHost>();
  protected readonly hosts: readonly {
    readonly key: ServerHost;
    readonly name: string;
    readonly how: string;
  }[] = [
    { key: 'hetzner', name: 'Hetzner', how: 'Shipkeep orders and installs it.' },
    ...(['enzonic', 'ishosting'] as const).map((key) => ({
      key,
      name: GUIDES[key].name,
      how: 'You order it, then run a command.',
    })),
  ];
}

/** Ordering a server at a provider that Shipkeep cannot order from, up to the command to run on it. */
@Component({
  selector: 'sk-guided-order',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let guide = guides[host()];
    <ol class="m-0 flex list-none flex-col gap-4 p-0">
      <li class="flex gap-3">
        <span [class]="mark" aria-hidden="true">1</span>
        <div class="min-w-0 text-[13.5px] leading-[1.5] text-fg">
          {{ 'Order a VPS at {host}.' | t: { host: guide.name } }}
          <div class="mt-0.5 text-[12.5px] leading-[1.5] text-mute">{{ guide.order | t }}</div>
          <div
            class="mt-3 flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch"
          >
            <a class="btn" [href]="guide.site" target="_blank" rel="noopener noreferrer">{{
              'Open {host}' | t: { host: guide.name }
            }}</a>
            <a class="btn" [href]="offers" target="_blank" rel="noopener">{{
              'Guide and current offers' | t
            }}</a>
          </div>
          <div class="mt-3 text-[12.5px] leading-[1.5] text-mute">
            {{
              'The account is yours: {host} bills you, and Shipkeep cannot delete the server there.'
                | t: { host: guide.name }
            }}
          </div>
        </div>
      </li>
      <li class="flex gap-3">
        <span [class]="mark" aria-hidden="true">2</span>
        <div class="min-w-0 text-[13.5px] leading-[1.5] text-fg">
          {{ 'Open a terminal on it.' | t }}
          <div class="mt-0.5 text-[12.5px] leading-[1.5] text-mute">{{ guide.enter | t }}</div>
        </div>
      </li>
      <li class="flex gap-3">
        <span [class]="mark" aria-hidden="true">3</span>
        <div class="min-w-0 text-[13.5px] leading-[1.5] text-fg">
          {{ 'Run these lines there.' | t }}
        </div>
      </li>
    </ol>
  `,
})
export class GuidedOrder {
  readonly host = input.required<GuidedHost>();
  protected readonly guides = GUIDES;
  protected readonly offers = OFFERS;
  protected readonly mark =
    'grid size-[20px] shrink-0 place-items-center rounded-full border border-ctl2 text-[11px] text-fg3';
}
