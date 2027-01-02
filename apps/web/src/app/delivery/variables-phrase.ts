import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { I18n, type TextValues } from '../ui/i18n';

/** More names than this are counted, not listed. */
const MOST_NAMES = 5;

/**
 * A sentence about variables, whose `{names}` are written as code and listed as the interface
 * language lists things: "STRIPE_KEY and SENTRY_DSN".
 */
@Component({
  selector: 'sk-variables-phrase',
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Bound, not interpolated: no space comes between a name and the comma after it.
  template: `
    @for (part of parts(); track $index) {
      @if (part.code) {
        <code class="font-mono break-words text-fg" [textContent]="part.text"></code>
      } @else {
        <span [textContent]="part.text"></span>
      }
    }
  `,
})
export class VariablesPhrase {
  private readonly i18n = inject(I18n);
  readonly text = input.required<string>();
  readonly names = input.required<readonly string[]>();
  readonly values = input<TextValues>({});
  /** What follows the sentence, such as how a change is written. */
  readonly after = input('');
  protected readonly parts = computed((): readonly { text: string; code: boolean }[] => {
    const names = this.names();
    const few = names.length > MOST_NAMES ? names.slice(0, MOST_NAMES - 1) : names;
    const left = names.length - few.length;
    const listed = [...few, ...(left ? [this.i18n.count(left, '{n} other', '{n} others')] : [])];
    let index = 0;
    const list = new Intl.ListFormat(this.i18n.language(), { type: 'conjunction' })
      .formatToParts(listed)
      .map(({ type, value }) => ({
        text: value,
        code: type === 'element' && index++ < few.length,
      }));
    const [before = '', after = ''] = this.i18n.t(this.text(), this.values()).split('{names}');
    return [
      { text: before, code: false },
      ...list,
      { text: after, code: false },
      { text: this.after() && this.i18n.t(this.after(), this.values()), code: false },
    ].filter(({ text }) => text);
  });
}
