import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  inject,
  Renderer2,
  signal,
} from '@angular/core';

import { Icon } from '../shell/icon';
import { T } from './i18n';

/**
 * A password field with a button that shows what was typed, and hides it again: a person can check
 * a long password before sending it. Wrap the field: `<sk-reveal><input type="password" …></sk-reveal>`,
 * or the textarea of a secret (ui/secret-text.ts). The field stays the form's own; only its type, or
 * the style of a textarea, changes, and it starts hidden.
 */
@Component({
  selector: 'sk-reveal',
  imports: [Icon, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ng-content />
    @if (available()) {
      <button
        type="button"
        class="sk-reveal-button"
        [attr.aria-label]="'Show password' | t"
        [attr.aria-pressed]="shown()"
        [attr.aria-controls]="fieldId()"
        (click)="toggle()"
      >
        <sk-icon [name]="shown() ? 'eye-off' : 'eye'" />
      </button>
    }
  `,
  host: { class: 'relative block' },
})
export class Reveal {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly renderer = inject(Renderer2);
  /** Only a password field gets the button: a shared field template may hold an email too. */
  protected readonly available = signal(false);
  protected readonly shown = signal(false);
  protected readonly fieldId = signal<string | null>(null);

  constructor() {
    afterNextRender(() => {
      const field = this.field();
      if (!field || (field instanceof HTMLInputElement && field.type !== 'password')) return;
      this.available.set(true);
      this.renderer.addClass(field, 'sk-reveal-input');
      this.fieldId.set(field.id || null);
    });
  }

  protected toggle(): void {
    const field = this.field();
    if (!field) return;
    this.shown.update((shown) => !shown);
    if (field instanceof HTMLInputElement)
      this.renderer.setProperty(field, 'type', this.shown() ? 'text' : 'password');
    else if (this.shown()) this.renderer.addClass(field, 'sk-secret-shown');
    else this.renderer.removeClass(field, 'sk-secret-shown');
  }

  private field(): HTMLInputElement | HTMLTextAreaElement | null {
    return this.host.nativeElement.querySelector<HTMLInputElement | HTMLTextAreaElement>(
      'input, textarea.sk-secret-text',
    );
  }
}
