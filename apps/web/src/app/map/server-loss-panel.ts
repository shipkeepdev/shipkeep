import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AMBER, GREEN, GREY, RED } from '../dashboard/format';
import { type IconName } from '../shell/icons';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { type LossView, type Visited } from './server-loss-view';

const OUTCOMES: Readonly<
  Record<Visited['outcome'], { readonly icon: IconName; readonly color: string }>
> = {
  answers: { icon: 'check', color: GREEN },
  weakened: { icon: 'alert-triangle', color: AMBER },
  stops: { icon: 'x', color: RED },
  already: { icon: 'minus', color: GREY },
};

/** What a simulation says, in three lists: who would notice, what would be lost, what to do. */
@Component({
  selector: 'sk-server-loss-panel',
  imports: [Icon, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="grid grid-cols-[repeat(auto-fit,minmax(min(240px,100%),1fr))] gap-x-8 gap-y-6">
      <section>
        <h2 class="m-0 mb-2.5 text-[12px] font-normal text-mute">
          {{ 'What your visitors would see' | t }}
        </h2>
        <ul class="m-0 flex list-none flex-col gap-2 p-0 text-[13px]">
          @for (one of view().visitors; track one.address.hostname) {
            <li class="flex items-start gap-2">
              <sk-icon
                [name]="outcomes[one.outcome].icon"
                class="mt-px text-[14px]"
                [style.color]="outcomes[one.outcome].color"
              />
              <span
                class="min-w-0 [overflow-wrap:anywhere]"
                [class.text-red]="one.outcome === 'stops'"
                >{{ one.address.hostname }}
                @if (one.text; as text) {
                  <span [class.text-mute]="one.outcome !== 'stops'">{{
                    text.t | t: text.values
                  }}</span>
                }
              </span>
            </li>
          } @empty {
            <li class="text-mute">{{ 'No address leads to this environment.' | t }}</li>
          }
        </ul>
      </section>
      <section>
        <h2 class="m-0 mb-2.5 text-[12px] font-normal text-mute">
          {{ 'What would be lost' | t }}
        </h2>
        <ul class="m-0 flex list-none flex-col gap-2 p-0 text-[13px]">
          @for (one of view().lost; track one.id) {
            <li>
              <span class="mr-1.5 font-medium">{{ one.name }}</span>
              <span class="text-fg2">{{ one.text.t | t: one.text.values }}</span>
            </li>
          } @empty {
            <li class="text-mute">{{ 'No data: it holds none.' | t }}</li>
          }
        </ul>
      </section>
      <section>
        <h2 class="m-0 mb-2.5 text-[12px] font-normal text-mute">
          {{ 'To start again, in this order' | t }}
        </h2>
        <ol class="m-0 flex list-decimal flex-col gap-2 pl-[18px] text-[13px] leading-[17px]">
          @for (step of view().steps; track $index) {
            <li class="[overflow-wrap:anywhere]">
              {{ step.text.t | t: step.text.values }}
              @if (step.detail; as detail) {
                <span class="mt-1 block text-[12px] text-mute">{{
                  detail.t | t: detail.values
                }}</span>
              }
            </li>
          } @empty {
            <li class="-ml-[18px] list-none text-mute">{{ 'Nothing to do.' | t }}</li>
          }
        </ol>
      </section>
    </div>
    <div
      class="mt-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-line pt-4"
    >
      <div class="flex-[1_1_300px] text-[13px] leading-[18px]">
        @if (view().advice; as advice) {
          {{ advice.text.t | t: advice.text.values }}
        }
        <p class="mt-1 text-[12px] text-mute">
          {{
            'This is a simulation: nothing is stopped. Shipkeep does not move services by itself yet.'
              | t
          }}
        </p>
      </div>
      @if (view().advice?.link; as link) {
        <a class="btn btn-primary" [routerLink]="link" [queryParams]="backups(link)">{{
          'Set the backups' | t
        }}</a>
      }
    </div>
  `,
  host: { class: 'block bg-[#0a0a0b] px-5 pt-[22px] pb-5' },
})
export class ServerLossPanel {
  readonly view = input.required<LossView>();
  protected readonly outcomes = OUTCOMES;

  /** An application keeps its backups with its volumes, a database in a section of its own. */
  protected backups(link: readonly string[]): Record<string, string> {
    return link.includes('databases')
      ? { section: 'backups' }
      : { tab: 'config', section: 'storage' };
  }
}
