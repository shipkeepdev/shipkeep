import { ChangeDetectionStrategy, Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';

import { I18n } from './i18n';
import { Reveal } from './reveal';
import { SecretText, secretValue } from './secret-text';

@Component({
  imports: [ReactiveFormsModule, Reveal, SecretText],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <form [formGroup]="form" (ngSubmit)="sent = sent + 1">
      <label for="key">Value</label>
      <sk-reveal><textarea id="key" skSecretText formControlName="value"></textarea></sk-reveal>
      <button type="submit" [disabled]="form.invalid">Save</button>
    </form>
  `,
})
class Host {
  readonly form = new FormGroup({ value: new FormControl('', { nonNullable: true }) });
  sent = 0;
}

describe('the field of a secret', () => {
  function setup() {
    TestBed.configureTestingModule({ imports: [Host] });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(Host);
    document.body.append(fixture.nativeElement as HTMLElement);
    fixture.detectChanges();
    TestBed.tick();
    const root = fixture.nativeElement as HTMLElement;
    const field = root.querySelector<HTMLTextAreaElement>('#key');
    const eye = root.querySelector<HTMLButtonElement>('#key ~ button');
    if (!field || !eye) throw new Error('no field or no button');
    const write = (text: string) => {
      field.value = text;
      field.dispatchEvent(new Event('input'));
      TestBed.tick();
    };
    const press = (init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, ...init });
      field.dispatchEvent(event);
      return event.defaultPrevented;
    };
    return { host: fixture.componentInstance, field, eye, write, press };
  }

  it('keeps the line breaks, and is as high as its lines up to eight', () => {
    const { host, field, write } = setup();
    expect(field.rows).toBe(1);
    write('one\ntwo\nthree');
    expect(host.form.value.value).toBe('one\ntwo\nthree');
    expect(field.rows).toBe(3);
    write(Array.from({ length: 28 }, () => 'line').join('\n'));
    expect(field.rows).toBe(8);
    host.form.reset();
    TestBed.tick();
    expect(field.rows).toBe(1);
  });

  it('starts hidden, then shows and hides its text from the button', () => {
    const { field, eye } = setup();
    expect(field.classList.contains('sk-secret-text')).toBe(true);
    expect(field.classList.contains('sk-secret-shown')).toBe(false);
    expect(eye.getAttribute('aria-controls')).toBe('key');
    eye.click();
    TestBed.tick();
    expect(field.classList.contains('sk-secret-shown')).toBe(true);
    expect(eye.getAttribute('aria-pressed')).toBe('true');
    eye.click();
    TestBed.tick();
    expect(field.classList.contains('sk-secret-shown')).toBe(false);
  });

  it('is never kept nor sent anywhere by the browser', () => {
    const { field } = setup();
    expect(field.getAttribute('autocomplete')).toBe('off');
    expect(field.getAttribute('spellcheck')).toBe('false');
  });

  it('sends on Enter like a field of one line, and adds a line to a value that has several', () => {
    const { host, write, press } = setup();
    write('token');
    expect(press()).toBe(true);
    expect(host.sent).toBe(1);
    // A copied line often ends with a line break: it is still one line.
    write('token\n');
    expect(press()).toBe(true);
    expect(host.sent).toBe(2);
    expect(press({ shiftKey: true })).toBe(false);
    expect(press({ isComposing: true })).toBe(false);
    write('one\ntwo');
    expect(press()).toBe(false);
    expect(host.sent).toBe(2);
  });

  it('drops the one line break that a copied line ends with', () => {
    expect(secretValue('token\n')).toBe('token');
    expect(secretValue('token\r\n')).toBe('token');
    expect(secretValue('one\ntwo\n\n')).toBe('one\ntwo\n');
    expect(secretValue(' token ')).toBe(' token ');
  });
});
