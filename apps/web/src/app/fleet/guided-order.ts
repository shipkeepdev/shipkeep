import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';

import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { Said } from './said';
import { GUIDED, type Purchase, total } from './server-shops';
import { SponsorOffer } from './sponsor-offer';

/** After the order at a provider: what was chosen, then the way to the command to run on it. */
@Component({
  selector: 'sk-guided-order',
  imports: [Icon, Said, SponsorOffer, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let there = shop();
    <div class="flex flex-col gap-5">
      <div
        class="flex flex-wrap items-center gap-x-5 gap-y-3 rounded-xl border border-line px-4 py-3.5"
      >
        <img
          [src]="there.logo.file"
          [width]="there.logo.width"
          [height]="there.logo.height"
          [alt]="there.name"
          [class]="purchase().host === 'enzonic' ? '-ml-2' : ''"
        />
        <div class="min-w-0 flex-1 text-[13px] text-fg2 max-sm:order-1 max-sm:basis-full">
          @if (plan(); as one) {
            {{ one | said }}
          } @else {
            {{ 'The server you ordered there' | t }}
          }
        </div>
        <button type="button" class="btn btn-sm max-sm:ml-auto" (click)="another.emit()">
          {{ 'Choose another server' | t }}
        </button>
      </div>
      <ol class="m-0 flex list-none flex-col gap-4 p-0">
        <li class="flex gap-3">
          <span [class]="mark" aria-hidden="true">1</span>
          <div class="min-w-0 text-[13.5px] leading-[1.5] text-fg">
            {{ 'Finish the order on their page, with:' | t }}
            <ul class="m-0 mt-1 flex list-none flex-col gap-0.5 p-0">
              @for (option of there.options; track option.t) {
                <li class="text-[12.5px] leading-[1.5] text-mute">{{ option | said }}</li>
              }
            </ul>
            <sk-sponsor-offer class="mt-2.5 block max-w-[420px]" [offer]="there.offer" />
            <a
              class="mt-2.5 inline-flex items-center gap-1.5 text-[12.5px] text-fg3 underline decoration-ctl2 underline-offset-4 hover:text-fg"
              [href]="page()"
              target="_blank"
              rel="noopener noreferrer"
              >{{ 'Open their page again' | t }} <sk-icon name="external-link"
            /></a>
          </div>
        </li>
        <li class="flex gap-3">
          <span [class]="mark" aria-hidden="true">2</span>
          <div class="min-w-0 text-[13.5px] leading-[1.5] text-fg">
            {{ 'Open a terminal on it.' | t }}
            <div class="mt-0.5 text-[12.5px] leading-[1.5] text-mute">{{ there.enter | t }}</div>
          </div>
        </li>
        <li class="flex gap-3">
          <span [class]="mark" aria-hidden="true">3</span>
          <div class="min-w-0 text-[13.5px] leading-[1.5] text-fg">
            {{ 'Run these lines there.' | t }}
          </div>
        </li>
      </ol>
    </div>
  `,
})
export class GuidedOrder {
  private readonly i18n = inject(I18n);
  readonly purchase = input.required<Purchase>();
  /** Back to the servers of the provider. */
  readonly another = output();
  protected readonly mark =
    'grid size-[20px] shrink-0 place-items-center rounded-full border border-ctl2 text-[11px] text-fg3';
  protected readonly shop = computed(() => GUIDED[this.purchase().host]);
  protected readonly plan = computed(() => {
    const { plans, currency } = this.shop();
    const plan = plans.find(({ id }) => id === this.purchase().plan);
    return (
      plan && {
        t:
          plan.ipv4 === null
            ? '{model} at {price} a month, without the IPv4 address'
            : '{model} at {price} a month',
        values: { model: plan.name, price: this.i18n.money(total(plan), currency) },
      }
    );
  });
  protected readonly page = computed(() => {
    const { plan, place } = this.purchase();
    return plan ? this.shop().order(plan, place) : this.shop().site;
  });
}
