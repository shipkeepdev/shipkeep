import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';

import { I18n, T } from '../ui/i18n';

import { cheapest, GUIDED, isGuided, type ServerHost, SHOPS } from './server-shops';

/** The providers, by their logo: from what price, where, and who orders the server there. */
@Component({
  selector: 'sk-server-hosts',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-2.5">
      <h3 id="server-host-label" class="m-0 text-[14px] font-medium text-fg">
        {{ 'Hosting provider' | t }}
      </h3>
      <div
        class="grid grid-cols-3 gap-2.5 max-md:grid-cols-1"
        role="radiogroup"
        aria-labelledby="server-host-label"
      >
        @for (one of hosts(); track one.key) {
          <label
            class="relative flex min-w-0 cursor-pointer flex-col gap-3 rounded-xl border p-4 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-rose"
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
            <span class="flex h-[30px] items-center justify-between gap-3">
              <img
                [src]="one.logo.file"
                [width]="one.logo.width"
                [height]="one.logo.height"
                [alt]="one.name"
                [class]="one.key === 'enzonic' ? '-ml-2' : ''"
              />
              @if (one.offer; as offer) {
                <span
                  class="pill ml-auto border-fg3 py-px text-[11.5px] whitespace-nowrap text-fg"
                  >{{ '{percent}% off' | t: { percent: offer.percent } }}</span
                >
              }
              <span
                class="grid size-[16px] shrink-0 place-items-center rounded-full border"
                [class]="host() === one.key ? 'border-paper' : 'border-ctl2'"
                aria-hidden="true"
              >
                @if (host() === one.key) {
                  <span class="size-[8px] rounded-full bg-paper"></span>
                }
              </span>
            </span>
            <span class="min-w-0 text-[12.5px] leading-[1.55] text-mute">
              <span class="block text-[13.5px] text-fg">{{
                one.from | t: { price: one.price }
              }}</span>
              <span class="block">{{ one.where | t }}</span>
              <span class="block">{{ one.how | t }}</span>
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
  private readonly i18n = inject(I18n);
  readonly host = input.required<ServerHost>();
  readonly chosen = output<ServerHost>();
  protected readonly hosts = computed(() =>
    (['hetzner', 'enzonic', 'ishosting'] as const).map((key) => {
      const { plans, currency, ...shop } = SHOPS[key];
      return {
        ...shop,
        key,
        offer: isGuided(key) ? GUIDED[key].offer : null,
        price: this.i18n.money(cheapest(plans), currency),
        from: plans.some(({ ipv4 }) => ipv4 === null)
          ? 'From {price} a month, IPv4 address not included'
          : 'From {price} a month',
        how: isGuided(key)
          ? 'Ordered on their site, then one command to run.'
          : 'Ordered here, installed by Shipkeep.',
      };
    }),
  );
}
