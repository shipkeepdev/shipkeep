import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { T } from '../ui/i18n';

/** Where the server will be. */
@Component({
  selector: 'sk-server-places',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex min-w-0 flex-col gap-2" role="radiogroup" aria-labelledby="server-place-label">
      <div id="server-place-label" class="text-[12px] text-fg3">{{ 'Place' | t }}</div>
      <div class="flex flex-wrap gap-2">
        @for (place of places(); track place.id) {
          <label
            class="relative cursor-pointer rounded-lg border px-3 py-[7px] text-[13px] has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-rose"
            [class]="
              chosen() === place.id
                ? 'border-fg bg-sel text-fg'
                : 'border-ctl text-fg3 hover:text-fg'
            "
          >
            <input
              type="radio"
              class="sr-only"
              name="server-place"
              [value]="place.id"
              [checked]="chosen() === place.id"
              (change)="choose.emit(place.id)"
            />{{ place.name | t }}
          </label>
        }
      </div>
    </div>
  `,
})
export class ServerPlaces {
  readonly places = input.required<readonly { readonly id: string; readonly name: string }[]>();
  readonly chosen = input.required<string>();
  readonly choose = output<string>();
}
