import { afterEveryRender, Directive, ElementRef, inject, signal } from '@angular/core';

/** The most lines shown at once, as in its style: a longer value scrolls. */
const MOST_ROWS = 8;

/**
 * The field of a secret: `<sk-reveal><textarea skSecretText …></textarea></sk-reveal>`. A password
 * field takes the line breaks out of what is pasted, which breaks a private key without a word. So
 * this is a textarea whose text is hidden by its style. It looks and answers like a field of one
 * line until its value needs more. With `autocomplete` off, a browser does not keep the text to
 * fill the page in again, and without the spell check it sends it nowhere.
 */
@Directive({
  selector: 'textarea[skSecretText]',
  host: {
    class: 'sk-secret-text',
    autocomplete: 'off',
    autocapitalize: 'none',
    spellcheck: 'false',
    '[attr.rows]': 'rows()',
    '(keydown.enter)': 'enter($event)',
  },
})
export class SecretText {
  private readonly field = inject<ElementRef<HTMLTextAreaElement>>(ElementRef).nativeElement;
  protected readonly rows = signal(1);

  constructor() {
    // `field-sizing` gives the height. Where a browser lacks it, the lines of the value do. The
    // page writes the value too: a form that is emptied, a `.env` that fills it in.
    afterEveryRender(() => {
      this.rows.set(Math.min(this.field.value.split('\n').length, MOST_ROWS));
    });
  }

  /** Enter sends a value of one line, as in every field. Shift and Enter add a line. */
  protected enter(event: Event): void {
    const several = secretValue(this.field.value).includes('\n');
    if (several || (event as KeyboardEvent).isComposing) return;
    event.preventDefault();
    this.field.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
  }
}

/**
 * The secret in a field's text: without the line break that a copied line ends with, as the CLI. Only
 * for what is sent, never for what the field holds: while it is typed, that break may be the one
 * before the next line.
 */
export function secretValue(text: string): string {
  return text.replace(/\r?\n$/, '');
}
