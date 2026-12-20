import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';

import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { T } from '../ui/i18n';

/** What a page that does not exist yet will be for, and what does the job meanwhile. */
export interface ComingSoon {
  readonly title: string;
  readonly icon: IconName;
  readonly will: string;
  readonly today: string;
}

/** A feature that is planned: its name and what it will do, never an example of it. */
@Component({
  selector: 'sk-coming-soon-page',
  imports: [Icon, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let soon = what();
    <div class="page">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="page-title">{{ soon.title | t }}</h1>
        <span class="pill">{{ 'Coming soon' | t }}</span>
      </div>
      <section class="card flex max-w-[640px] items-start gap-4 p-5">
        <span
          class="grid size-10 shrink-0 place-items-center rounded-[11px] border border-ctl text-fg2"
          ><sk-icon [name]="soon.icon" class="text-[20px]"
        /></span>
        <div class="flex min-w-0 flex-col gap-2 text-[13.5px] leading-[1.6] text-pretty">
          <p class="text-fg2">{{ soon.will | t }}</p>
          <p class="text-mute2">{{ soon.today | t }}</p>
        </div>
      </section>
    </div>
  `,
})
export class ComingSoonPage {
  private readonly data = toSignal(inject(ActivatedRoute).data, { requireSync: true });
  protected readonly what = computed(() => this.data()['soon'] as ComingSoon);
}
