import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { Icon } from '../shell/icon';
import type { IconName } from '../shell/icons';
import { T } from '../ui/i18n';

import { Said } from './said';
import type { Text } from './server-view';

/** A server as the catalogue shows it: what it costs, then what it is made of. */
export interface PlanCard {
  readonly id: string;
  readonly name: string;
  readonly price: string;
  readonly processors: Text;
  readonly memory: Text;
  readonly disk: Text;
  readonly recommended: boolean;
  /** False when the provider has none left. */
  readonly available: boolean;
}

/** The servers of a provider, one card each. What is projected takes the place of a last card. */
@Component({
  selector: 'sk-server-plans',
  imports: [Icon, Said, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="grid grid-cols-3 gap-2.5 max-xl:grid-cols-2 max-sm:grid-cols-1">
      <div class="contents" role="radiogroup" [attr.aria-labelledby]="labelledby()">
        @for (plan of plans(); track plan.id) {
          <label
            class="relative flex min-w-0 flex-col gap-3 rounded-xl border p-4 has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-rose"
            [class]="
              plan.id === chosen()
                ? 'cursor-pointer border-fg bg-sel'
                : plan.available
                  ? 'cursor-pointer border-ctl hover:border-ctl2'
                  : 'border-line opacity-55'
            "
          >
            <input
              type="radio"
              class="sr-only"
              name="server-plan"
              [value]="plan.id"
              [checked]="plan.id === chosen()"
              [disabled]="!plan.available"
              (change)="choose.emit(plan.id)"
            />
            <span
              class="flex flex-col gap-1.5 max-sm:flex-row max-sm:items-center max-sm:justify-between"
            >
              <span class="flex min-h-[24px] items-center justify-between gap-2">
                <span class="text-[13px] font-medium text-fg2">{{ plan.name }}</span>
                @if (!plan.available) {
                  <span class="pill py-px text-[11px]">{{ 'Sold out' | t }}</span>
                } @else if (plan.recommended) {
                  <span class="pill border-fg3 py-px text-[11px] text-fg">{{
                    'Recommended' | t
                  }}</span>
                }
              </span>
              <span class="flex items-baseline gap-1.5 whitespace-nowrap">
                <span class="text-[21px] tracking-[-0.02em] text-fg max-sm:text-[18px]">{{
                  plan.price
                }}</span>
                <span class="text-[12px] text-mute">{{ 'a month' | t }}</span>
              </span>
            </span>
            <span
              class="flex flex-col gap-1.5 border-t border-line2 pt-3 text-[12.5px] text-fg3 max-sm:flex-row max-sm:flex-wrap max-sm:gap-x-4"
            >
              @for (part of parts; track part.of) {
                <span class="flex items-center gap-2">
                  <sk-icon [name]="part.icon" class="text-[14px] text-dim" />
                  {{ plan[part.of] | said }}
                </span>
              }
            </span>
          </label>
        }
      </div>
      <ng-content />
    </div>
  `,
})
export class ServerPlans {
  readonly plans = input.required<readonly PlanCard[]>();
  readonly chosen = input.required<string>();
  /** The id of the title these cards answer to. */
  readonly labelledby = input.required<string>();
  readonly choose = output<string>();
  protected readonly parts: readonly {
    readonly of: 'processors' | 'memory' | 'disk';
    readonly icon: IconName;
  }[] = [
    { of: 'processors', icon: 'cpu' },
    { of: 'memory', icon: 'device-sd-card' },
    { of: 'disk', icon: 'database' },
  ];
}
