import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormGroup } from '@angular/forms';

import { ShellContext } from '../shell/shell-context';
import { I18n } from '../ui/i18n';

import { ReauthForm, reauthControls } from './reauth-form';

@Component({
  imports: [ReauthForm],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<sk-reauth-form [form]="form" prefix="grant" label="Give role" [send]="send" />`,
})
class Host {
  readonly form = new FormGroup(reauthControls());
  readonly sent: unknown[] = [];
  readonly send = (proof: unknown): Promise<void> => {
    this.sent.push(proof);
    return Promise.resolve();
  };
}

describe('the form that asks for a fresh password and second factor', () => {
  function open(mfa: boolean | null, state = signal(mfa)) {
    TestBed.configureTestingModule({
      imports: [Host],
      providers: [{ provide: ShellContext, useValue: { mfa: state } }],
    });
    TestBed.inject(I18n).use('en');
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const type = (id: string, value: string) => {
      const field = root.querySelector<HTMLInputElement>(`#${id}`);
      if (!field) throw new Error(`no ${id}`);
      field.value = value;
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    const submit = () => root.querySelector<HTMLButtonElement>('button[type="submit"]');
    return { fixture, root, type, submit };
  }

  it('asks for the code of an account with a second factor, and says which', () => {
    const { root, type, submit } = open(true);
    const code = root.querySelector<HTMLInputElement>('#grant-code');
    expect(code?.required).toBe(true);
    expect(code?.placeholder).toBe('Required');
    const hint = root.querySelector(`#${code?.getAttribute('aria-describedby') ?? ''}`);
    expect(hint?.textContent).toContain('the code your app shows, or a recovery code');
    type('grant-password', 'correct horse battery staple');
    // Nothing goes to the server without it: no refusal that names no reason.
    expect(submit()?.disabled).toBe(true);
    type('grant-code', '123456');
    expect(submit()?.disabled).toBe(false);
  });

  it('asks no code of an account without a second factor', () => {
    const { root, type, submit } = open(false);
    expect(root.querySelector('#grant-code')).toBeNull();
    type('grant-password', 'correct horse battery staple');
    expect(submit()?.disabled).toBe(false);
  });

  it('forgets a code typed before the account turned out to have no second factor', () => {
    const mfa = signal<boolean | null>(null);
    const { root, type, submit, fixture } = open(null, mfa);
    type('grant-password', 'correct horse battery staple');
    // Not a valid code: the form waits for a correct one, or none.
    type('grant-code', '123');
    expect(submit()?.disabled).toBe(true);
    mfa.set(false);
    TestBed.tick();
    fixture.detectChanges();
    expect(root.querySelector('#grant-code')).toBeNull();
    expect(fixture.componentInstance.form.controls.code.value).toBe('');
    expect(submit()?.disabled).toBe(false);
  });

  it('offers the code without requiring it while the second factor is not known yet', () => {
    const { root } = open(null);
    const code = root.querySelector<HTMLInputElement>('#grant-code');
    expect(code?.required).toBe(false);
    expect(code?.placeholder).toBe('if enabled');
  });
});
