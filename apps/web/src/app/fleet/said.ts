import { inject, Pipe, type PipeTransform } from '@angular/core';

import { I18n } from '../ui/i18n';

import type { Text } from './server-view';

/** A text with its values, in the language of the interface. */
export function say(i18n: I18n, { t, values, count }: Text): string {
  return count ? i18n.count(count.n, t, count.other, values) : i18n.t(t, values);
}

/** `{{ row.text | said }}`. Not pure: it reads the language signal, so a switch re-renders. */
@Pipe({ name: 'said', pure: false })
export class Said implements PipeTransform {
  private readonly i18n = inject(I18n);
  transform(text: Text | null | undefined): string {
    return text ? say(this.i18n, text) : '';
  }
}
