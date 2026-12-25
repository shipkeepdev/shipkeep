import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
} from '@angular/core';

import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { type BillLine, ServerBill } from './server-bill';
import { modelParts, suggestedModel } from './server-offers';
import { ServerPlaces } from './server-places';
import { ServerPlans } from './server-plans';
import {
  GUIDED,
  isGuided,
  PRICES_READ,
  type Purchase,
  reduced,
  type ServerHost,
  SHOPS,
  total,
} from './server-shops';
import { raw, type Text } from './server-view';
import { Said } from './said';
import { SponsorOffer } from './sponsor-offer';

/**
 * The servers of a provider, what the chosen one costs a month and who is paid. It is bought on the
 * site of the provider, or here at Hetzner, whose own prices take over once it is connected.
 */
@Component({
  selector: 'sk-server-catalogue',
  imports: [Icon, Said, ServerBill, ServerPlaces, ServerPlans, SponsorOffer, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let name = shop().name;
    <div
      class="grid grid-cols-[minmax(0,1fr)_minmax(300px,360px)] items-start gap-7 max-lg:grid-cols-1"
    >
      <div class="flex min-w-0 flex-col gap-4">
        <div>
          <h3 id="server-plan-label" class="m-0 text-[14px] font-medium text-fg">
            {{ 'Server' | t }}
          </h3>
          <p class="m-0 mt-1 text-[12.5px] leading-[1.55] text-mute">
            {{
              'With 4 GB of memory, it also builds your applications. 2 GB is enough to run ready-made images.'
                | t
            }}
          </p>
        </div>
        @if (guided()?.places; as places) {
          @if (places.length) {
            <sk-server-places [places]="places" [chosen]="place()" (choose)="place.set($event)" />
          }
        }
        <sk-server-plans
          labelledby="server-plan-label"
          [plans]="cards()"
          [chosen]="plan().id"
          (choose)="chosen.set($event)"
        >
          @if (guided(); as there) {
            <a
              class="flex min-h-[64px] items-center justify-center gap-2 rounded-xl border border-dashed border-ctl2 p-4 text-[13px] text-fg3 hover:text-fg"
              [href]="there.site"
              target="_blank"
              rel="noopener noreferrer"
              >{{ 'See all their servers' | t }} <sk-icon name="external-link"
            /></a>
          }
        </sk-server-plans>
        <p class="m-0 text-[12px] leading-[1.55] text-mute">
          {{ scope() | said }}
        </p>
      </div>
      <section
        class="flex min-w-0 flex-col gap-4 rounded-xl border border-line p-5 max-sm:p-4"
        aria-labelledby="server-bill-label"
      >
        <h3 id="server-bill-label" class="m-0 text-[14px] font-medium text-fg">
          {{ 'What you pay {host}' | t: { host: name } }}
        </h3>
        <sk-server-bill
          [lines]="lines()"
          [label]="period()"
          [total]="sum()"
          [below]="lower()"
          [strong]="true"
        />
        @if (guided(); as there) {
          <sk-sponsor-offer [offer]="there.offer" />
          <div class="border-t border-line2 pt-4">
            <div class="text-[13px] text-fg">
              {{ 'Choose this on their page' | t }}
            </div>
            <ul class="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
              @for (option of there.options; track option.t) {
                <li class="flex gap-2 text-[12.5px] leading-[1.5] text-fg3">
                  <sk-icon name="check" class="mt-[3px] shrink-0 text-[13px] text-fg" />
                  <span>{{ option | said }}</span>
                </li>
              }
            </ul>
          </div>
          <a
            class="btn btn-primary"
            [href]="there.order(plan().id, place())"
            target="_blank"
            rel="noopener noreferrer"
            (click)="buy(plan().id)"
            >{{ 'Order at {host}' | t: { host: name } }} <sk-icon name="external-link"
          /></a>
          <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
            {{
              'You pay on their site, from your own account, and cancel there too. Shipkeep adds nothing to the price.'
                | t
            }}
          </p>
          <div class="flex flex-col items-start gap-2 text-[12.5px]">
            <button type="button" [class]="link" (click)="buy(null)">
              {{ 'I already have it: show the command' | t }}
            </button>
          </div>
        } @else {
          <button type="button" class="btn btn-primary" (click)="connect.emit(plan().id)">
            {{ 'Connect {host} to order it' | t: { host: name } }}
          </button>
          <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
            {{
              '{host} bills your own account by the hour, until the server is deleted. Shipkeep adds nothing to the price.'
                | t: { host: name }
            }}
          </p>
          <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
            {{
              'Nothing is bought yet: once connected, you see today’s price and what is left, then you confirm.'
                | t
            }}
          </p>
        }
      </section>
    </div>
  `,
})
export class ServerCatalogue {
  private readonly i18n = inject(I18n);
  readonly host = input.required<ServerHost>();
  /** The person goes to the site of the provider to buy it, or did already. */
  readonly bought = output<Purchase>();
  /** The model to order here, once its provider is connected. */
  readonly connect = output<string>();

  protected readonly link =
    'cursor-pointer text-mute underline decoration-ctl2 underline-offset-4 hover:text-fg';
  protected readonly shop = computed(() => SHOPS[this.host()]);
  protected readonly guided = computed(() => {
    const host = this.host();
    return isGuided(host) ? GUIDED[host] : null;
  });
  protected readonly chosen = linkedSignal(() => suggestedModel(this.shop().plans)?.id ?? '');
  protected readonly place = linkedSignal(() => this.guided()?.places.at(0)?.id ?? '');
  protected readonly plan = computed(() => {
    const { plans } = this.shop();
    return plans.find(({ id }) => id === this.chosen()) ?? plans[0];
  });
  protected readonly cards = computed(() => {
    const { plans } = this.shop();
    const recommended = suggestedModel(plans);
    return plans.map((plan) => ({
      ...modelParts(plan),
      id: plan.id,
      name: plan.name,
      price: this.money(total(plan)),
      recommended: plan === recommended,
      available: true,
    }));
  });

  /** What the prices of the cards cover, where and when they were read. */
  protected readonly scope = computed((): Text => {
    const values = { date: this.i18n.date(PRICES_READ, 'mediumDate') };
    if (!this.guided())
      return {
        t: 'Prices in Europe, before tax, with the IPv4 address. Read on {date}.',
        values,
      };
    return this.plan().ipv4 === null
      ? {
          t: 'Prices without the IPv4 address that your visitors need: the order page says what it adds, and any tax. Read on {date}; what counts is their page.',
          values,
        }
      : {
          t: 'Prices before tax, with the dedicated IPv4 address that your visitors need. Read on {date}; what counts is their page.',
          values,
        };
  });
  protected readonly lines = computed((): readonly BillLine[] => {
    const { name, monthly, ipv4 } = this.plan();
    const place = this.guided()?.places.find(({ id }) => id === this.place())?.name;
    return [
      {
        label: place
          ? { t: '{model}, {place}', values: { model: name, place: this.i18n.t(place) } }
          : raw(name),
        value: raw(this.money(monthly)),
      },
      {
        label: { t: this.host() === 'enzonic' ? 'Dedicated IPv4 address' : 'IPv4 address' },
        value:
          ipv4 === null
            ? { t: 'See their page' }
            : ipv4
              ? raw(this.money(ipv4))
              : { t: 'Included' },
      },
    ];
  });
  protected readonly period = computed((): Text => ({
    t: !this.guided()
      ? 'A month at most, before tax'
      : this.plan().ipv4 === null
        ? 'Every month, without the IPv4 address'
        : 'Every month, before tax',
  }));
  protected readonly lower = computed((): BillLine | undefined => {
    const offer = this.guided()?.offer;
    return offer && { label: offer.period, value: raw(this.money(reduced(this.plan(), offer))) };
  });
  protected readonly sum = computed(() => this.money(total(this.plan())));

  private money(hundredths: number): string {
    return this.i18n.money(hundredths, this.shop().currency);
  }
  protected buy(plan: string | null): void {
    const host = this.host();
    if (isGuided(host)) this.bought.emit({ host, plan, place: this.place() });
  }
}
