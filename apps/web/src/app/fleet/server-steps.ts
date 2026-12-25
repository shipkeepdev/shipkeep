import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { Icon } from '../shell/icon';

import { Said } from './said';
import type { PairingRow } from './server-pairing-view';

/** What becomes of a server being added, one line per step, read aloud as it moves. */
@Component({
  selector: 'sk-server-steps',
  imports: [Icon, Said],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ol class="m-0 flex list-none flex-col p-0" aria-live="polite">
      @for (row of rows(); track row.text.t) {
        <li class="flex items-start gap-3 py-[9px]">
          <span class="mt-[2px] flex text-[15px]">
            @switch (row.state) {
              @case ('done') {
                <sk-icon name="check" class="text-green" />
              }
              @case ('now') {
                <span class="spinner" aria-hidden="true"></span>
              }
              @case ('stopped') {
                <sk-icon name="x" class="text-rose" />
              }
              @case ('warning') {
                <sk-icon name="alert-triangle" class="text-amber" />
              }
              @default {
                <span class="grid size-[15px] place-items-center"
                  ><span class="size-1.5 rounded-full bg-ctl2"></span
                ></span>
              }
            }
          </span>
          <div
            class="min-w-0 text-[13.5px]"
            [class]="
              row.state === 'todo' ? 'text-dim' : row.state === 'stopped' ? 'text-rose' : 'text-fg'
            "
          >
            {{ row.text | said }}
            @if (row.detail || row.code) {
              <div class="mt-0.5 text-[12.5px] leading-[1.5] text-mute">
                {{ row.detail | said }}
                @if (row.code) {
                  <span class="font-mono text-[12px] wrap-anywhere">{{ row.code }}</span>
                }
              </div>
            }
          </div>
        </li>
      }
    </ol>
  `,
})
export class ServerSteps {
  readonly rows = input.required<readonly PairingRow[]>();
}
