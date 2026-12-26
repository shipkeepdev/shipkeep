import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { Said } from './said';
import type { Text } from './server-view';

export interface BillLine {
  readonly label: Text;
  /** An amount goes through `raw`, so that it is never translated. */
  readonly value: Text;
}

/** What a server costs, line by line, up to the amount that is paid every month. */
@Component({
  selector: 'sk-server-bill',
  imports: [Said],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dl class="m-0 flex flex-col gap-2 text-[13px]">
      @for (line of lines(); track $index) {
        <div class="flex items-baseline justify-between gap-4">
          <dt class="min-w-0 text-fg3">{{ line.label | said }}</dt>
          <dd class="m-0 shrink-0 text-right text-fg2">{{ line.value | said }}</dd>
        </div>
      }
      <div class="mt-1.5 flex items-end justify-between gap-4 border-t border-line pt-3.5">
        <dt class="min-w-0 text-fg2">{{ label() | said }}</dt>
        <dd class="m-0 shrink-0 text-right text-[24px] leading-none tracking-[-0.02em] text-fg">
          {{ total() }}
        </dd>
      </div>
      @if (below(); as line) {
        <div
          class="flex items-baseline justify-between gap-4"
          [class]="strong() ? 'text-fg' : 'text-mute'"
        >
          <dt class="min-w-0">{{ line.label | said }}</dt>
          <dd class="m-0 shrink-0 text-right" [class]="strong() ? 'text-[16px]' : ''">
            {{ line.value | said }}
          </dd>
        </div>
      }
    </dl>
  `,
})
export class ServerBill {
  readonly lines = input.required<readonly BillLine[]>();
  /** What the total covers. */
  readonly label = input.required<Text>();
  readonly total = input.required<string>();
  /** The same amount seen otherwise: with tax, or with a discount. */
  readonly below = input<BillLine>();
  readonly strong = input(false);
}
