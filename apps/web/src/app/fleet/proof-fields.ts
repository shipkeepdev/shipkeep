import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';
import { required } from '../workspace/validators';

import { Said } from './said';
import type { Text } from './server-view';

export interface ProofControls {
  password: FormControl<string>;
  totp: FormControl<string>;
}
export type ProofErrors = Partial<Record<keyof ProofControls, Text>>;

export function proofControls(): ProofControls {
  return {
    password: new FormControl('', { nonNullable: true, validators: [required] }),
    totp: new FormControl('', { nonNullable: true }),
  };
}

/** What is missing. `mfa` is null while nobody knows whether the account has a second factor. */
export function proofErrors({ password, totp }: ProofControls, mfa: boolean | null): ProofErrors {
  return {
    ...(password.invalid ? { password: { t: 'Type your password.' } } : {}),
    ...(mfa && !totp.value.trim() ? { totp: { t: 'Type the code your app shows.' } } : {}),
  };
}

export function proofOf({ password, totp }: ProofControls): { password: string; totp?: string } {
  const code = totp.value.trim();
  return { password: password.value, ...(code ? { totp: code } : {}) };
}

/** The password and the second factor that an action takes again, side by side. */
@Component({
  selector: 'sk-proof-fields',
  imports: [ReactiveFormsModule, Reveal, Said, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex min-w-0 flex-col gap-1.5">
      <label [for]="prefix() + '-password'" class="text-[12px] text-fg3">{{
        'Your password' | t
      }}</label>
      <sk-reveal>
        <input
          [id]="prefix() + '-password'"
          class="input"
          type="password"
          [formControl]="controls().password"
          autocomplete="current-password"
          [attr.aria-describedby]="prefix() + '-password-error'"
          [attr.aria-invalid]="errors().password ? 'true' : null"
        />
      </sk-reveal>
      <p [id]="prefix() + '-password-error'" class="field-error mt-0" role="alert">
        @if (errors().password; as error) {
          {{ error | said }}
        }
      </p>
    </div>
    @if (shell.mfa() !== false) {
      <div class="flex min-w-0 flex-col gap-1.5">
        <label [for]="prefix() + '-totp'" class="text-[12px] text-fg3">{{
          'Authentication code' | t
        }}</label>
        <input
          [id]="prefix() + '-totp'"
          class="input font-mono"
          [formControl]="controls().totp"
          inputmode="numeric"
          autocomplete="one-time-code"
          [required]="shell.mfa() === true"
          [placeholder]="(shell.mfa() ? 'Required' : 'if enabled') | t"
          [attr.aria-describedby]="prefix() + '-totp-error'"
          [attr.aria-invalid]="errors().totp ? 'true' : null"
        />
        <p [id]="prefix() + '-totp-error'" class="field-error mt-0" role="alert">
          @if (errors().totp; as error) {
            {{ error | said }}
          }
        </p>
      </div>
    }
  `,
  host: { class: 'grid grid-cols-2 gap-3 max-sm:grid-cols-1' },
})
export class ProofFields {
  protected readonly shell = inject(ShellContext);
  readonly controls = input.required<ProofControls>();
  readonly errors = input<ProofErrors>({});
  /** Starts the ids of the fields: a page may show two of these. */
  readonly prefix = input.required<string>();
}
