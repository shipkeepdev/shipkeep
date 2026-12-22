import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import { Count } from '../ui/i18n';

/** One line of a change to a shipkeep.yml, from here or from the API. */
export interface ShownLine {
  readonly kind: 'same' | 'added' | 'removed' | 'skipped';
  readonly text?: string;
  readonly count?: number;
}

/** The lines of a change, added on green and removed on red, as the shipkeep.yml mockup has them. */
@Component({
  selector: 'sk-diff',
  imports: [Count],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<pre
    class="m-0 max-h-96 overflow-auto pb-2.5 font-mono text-[12px] leading-[1.75]"
    tabindex="0"
    [attr.aria-label]="label()"
  >@for (line of lines(); track $index) {@if (line.kind === 'skipped') {<span class="block px-3.5 text-dim">{{ line.count | count: '⋯ {n} unchanged line' : '⋯ {n} unchanged lines' }}</span>} @else {<span class="block px-3.5" [class.diff-added]="line.kind === 'added'" [class.diff-removed]="line.kind === 'removed'" [class.text-fg3]="line.kind === 'same'">{{ line.kind === 'removed' ? '- ' : line.kind === 'added' ? '+ ' : '  ' }}{{ line.text }}</span>}}</pre>`,
})
export class DiffView {
  readonly lines = input.required<readonly ShownLine[]>();
  /** What a screen reader calls it, translated. */
  readonly label = input.required<string>();
}
