import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import { I18n } from './i18n';
import { Reveal } from './reveal';

@Component({
  imports: [ReactiveFormsModule, Reveal],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <label for="secret">Password</label>
    <sk-reveal><input id="secret" type="password" [formControl]="password" /></sk-reveal>
    <sk-reveal><input id="mail" type="email" [formControl]="email" /></sk-reveal>
  `,
})
class Host {
  readonly password = new FormControl('correct horse battery staple', { nonNullable: true });
  readonly email = new FormControl('ada@example.com', { nonNullable: true });
}

describe('a password field that shows what was typed', () => {
  function setup() {
    TestBed.configureTestingModule({ imports: [Host] });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    TestBed.tick();
    const root = fixture.nativeElement as HTMLElement;
    const field = root.querySelector<HTMLInputElement>('#secret');
    const button = root.querySelector<HTMLButtonElement>('#secret ~ button');
    if (!field || !button) throw new Error('no field or no button');
    return { fixture, root, field, button };
  }

  it('starts hidden, then shows and hides it again from its button', () => {
    const { field, button, fixture } = setup();
    expect(field.type).toBe('password');
    expect(button.getAttribute('aria-label')).toBe('Show password');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('aria-controls')).toBe('secret');
    expect(button.type).toBe('button');
    button.click();
    TestBed.tick();
    expect(field.type).toBe('text');
    expect(button.getAttribute('aria-pressed')).toBe('true');
    // The value stays the form's own.
    expect(field.value).toBe('correct horse battery staple');
    expect(fixture.componentInstance.password.value).toBe('correct horse battery staple');
    button.click();
    TestBed.tick();
    expect(field.type).toBe('password');
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('leaves the text before the button, and gives other fields no button', () => {
    const { field, root } = setup();
    expect(field.classList.contains('sk-reveal-input')).toBe(true);
    expect(root.querySelector('#mail ~ button')).toBeNull();
  });
});
