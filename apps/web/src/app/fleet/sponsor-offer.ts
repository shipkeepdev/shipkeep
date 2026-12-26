import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  untracked,
} from '@angular/core';

import { PrivateClipboard } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { Said } from './said';
import { type Offer, OFFERS } from './server-shops';

/** What a sponsor takes off for the users of Shipkeep, and the code that says who sent them. */
@Component({
  selector: 'sk-sponsor-offer',
  imports: [Icon, Said, T],
  providers: [PrivateClipboard],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-2.5 rounded-xl border border-ctl2 bg-sel p-3.5">
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <span class="text-[13.5px] font-medium text-fg">{{ offer().headline | said }}</span>
        <button
          type="button"
          class="btn btn-sm border-dashed border-ctl2 font-mono"
          [attr.aria-label]="'Copy the code {code}' | t: { code: offer().code }"
          (click)="clipboard.copy(offer().code)"
        >
          {{ offer().code }} <sk-icon [name]="copied() ? 'check' : 'copy'" />
        </button>
      </div>
      <p class="m-0 text-[12px] leading-[1.5] text-fg3">
        <span role="status">{{ message() | t }}</span>
        {{ offer().terms | said }}
        <a
          class="underline decoration-ctl2 underline-offset-4 hover:text-fg"
          [href]="offers"
          target="_blank"
          rel="noopener"
          >{{ 'Offers of the day' | t }}</a
        >
      </p>
    </div>
  `,
})
export class SponsorOffer {
  protected readonly clipboard = inject(PrivateClipboard);
  readonly offer = input.required<Offer>();
  protected readonly offers = OFFERS;
  protected readonly copied = computed(
    () => this.clipboard.message()?.startsWith('Copied') ?? false,
  );
  /** The clipboard speaks of secrets elsewhere; this code is for everybody. */
  protected readonly message = computed(() =>
    this.copied() ? 'Code copied.' : (this.clipboard.message() ?? 'Enter the code when you pay.'),
  );

  constructor() {
    // Another code is not the one that was copied.
    effect(() => {
      if (this.offer().code)
        untracked(() => {
          this.clipboard.reset();
        });
    });
  }
}
