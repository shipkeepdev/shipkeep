import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';

import { MutationRunner } from '../identity/mutation-runner';
import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';
import { recoverOnEdit } from '../workspace/form-recovery';
import { required } from '../workspace/validators';

import { proofControls, proofErrors, type ProofErrors, ProofFields, proofOf } from './proof-fields';
import { Said } from './said';
import { refusedText } from './server-order-view';
import { HETZNER_CONSOLE, type ServerProvider, ServerOrdersApi } from './server-orders-api';
import type { Text } from './server-view';

/** Connects the Hetzner project an organization orders its servers in, or replaces its key. */
@Component({
  selector: 'sk-provider-connection',
  imports: [ProofFields, ReactiveFormsModule, Reveal, Said, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="grid grid-cols-2 gap-10 max-lg:grid-cols-1 max-lg:gap-6">
      <div class="flex min-w-0 flex-col gap-5">
        <h3 class="m-0 text-[14px] font-medium text-fg">
          {{ (connected() ? 'Another Hetzner key' : 'Connect Hetzner, once') | t }}
        </h3>
        <p class="m-0 text-[13.5px] leading-[1.55] text-fg2">
          {{
            'Shipkeep orders the server and installs it. You find it here, ready to deploy. The Hetzner account is yours, and Hetzner bills you.'
              | t
          }}
        </p>
        <ol class="m-0 flex list-none flex-col gap-3.5 p-0">
          @for (step of steps; track step.title; let i = $index) {
            <li class="flex gap-3">
              <span
                class="grid size-[20px] shrink-0 place-items-center rounded-full border border-ctl2 text-[11px] text-fg3"
                aria-hidden="true"
                >{{ i + 1 }}</span
              >
              <div class="min-w-0 text-[13.5px] leading-[1.5] text-fg">
                {{ step.title | t }}
                @if (step.detail) {
                  <div class="mt-0.5 text-[12.5px] leading-[1.5] text-mute">
                    {{ step.detail | t }}
                  </div>
                }
              </div>
            </li>
          }
        </ol>
        <a
          class="btn self-start max-sm:self-stretch"
          [href]="console"
          target="_blank"
          rel="noopener noreferrer"
          >{{ 'Open the Hetzner console' | t }}</a
        >
      </div>
      <form class="flex min-w-0 flex-col gap-4" [formGroup]="form" (ngSubmit)="connect()">
        <div class="flex min-w-0 flex-col gap-1.5">
          <label for="provider-key" class="text-[12px] text-fg3">{{ 'Hetzner key' | t }}</label>
          <sk-reveal>
            <input
              id="provider-key"
              class="input"
              type="password"
              formControlName="key"
              maxlength="256"
              autocomplete="off"
              spellcheck="false"
              aria-describedby="provider-key-hint provider-key-error"
              [attr.aria-invalid]="keyError() ? 'true' : null"
            />
          </sk-reveal>
          <span id="provider-key-hint" class="field-hint mt-0">
            @if (connected(); as provider) {
              {{
                'It takes the place of the key that ends in {hint}.' | t: { hint: provider.keyHint }
              }}
            } @else {
              {{ 'Encrypted, and never shown again.' | t }}
            }
          </span>
          <p id="provider-key-error" class="field-error mt-0" role="alert">
            @if (keyError(); as error) {
              {{ error | said }}
            }
          </p>
        </div>
        <sk-proof-fields
          class="border-t border-line2 pt-4"
          prefix="provider"
          [controls]="form.controls"
          [errors]="errors()"
        />
        @if (runner.problem(); as text) {
          <div class="alert" role="alert">{{ text | t }}</div>
        }
        <div class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch">
          <button type="submit" class="btn btn-primary" [disabled]="held()">
            {{ (runner.busy() ? 'Trying the key…' : 'Connect Hetzner') | t }}
          </button>
          @if (connected()) {
            <button type="button" class="btn" [disabled]="held()" (click)="disconnect()">
              {{ 'Disconnect Hetzner' | t }}
            </button>
          }
          <button type="button" class="btn" [disabled]="runner.busy()" (click)="cancelled.emit()">
            {{ (connected() ? 'Cancel' : 'Back to the servers') | t }}
          </button>
        </div>
        <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
          {{
            (connected()
              ? 'Without a key, the servers you ordered stay at Hetzner, which goes on billing them.'
              : 'Nothing is ordered at this step. You confirm each purchase, with its price.'
            ) | t
          }}
        </p>
      </form>
    </div>
  `,
})
export class ProviderConnection {
  private readonly api = inject(ServerOrdersApi);
  private readonly shell = inject(ShellContext);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  /** The one whose key is replaced, if there is one. */
  readonly connected = input<ServerProvider | null>(null);
  /** The provider with its new key, or null once it is disconnected. */
  readonly changed = output<ServerProvider | null>();
  readonly cancelled = output();
  protected readonly console = HETZNER_CONSOLE;
  protected readonly steps = [
    {
      title: 'Create a project for Shipkeep alone, in the Hetzner console.',
      detail: 'A key opens its project only: your other servers stay out of reach.',
    },
    {
      title: 'In that project, open Security, then API tokens.',
      detail: 'Create a token with the Read & Write permission.',
    },
    { title: 'Paste it here.', detail: '' },
  ];
  protected readonly form = new FormGroup({
    key: new FormControl('', { nonNullable: true, validators: [required] }),
    ...proofControls(),
  });
  protected readonly keyError = signal<Text | null>(null);
  protected readonly errors = signal<ProofErrors>({});
  protected readonly held = computed(() => this.runner.busy() || !!this.runner.cooldown());

  constructor() {
    recoverOnEdit(this.form, this.runner);
    this.form.controls.key.valueChanges.pipe(takeUntilDestroyed()).subscribe(() => {
      this.keyError.set(null);
    });
    for (const field of ['password', 'totp'] as const)
      this.form.controls[field].valueChanges.pipe(takeUntilDestroyed()).subscribe(() => {
        this.errors.update((errors) => ({ ...errors, [field]: undefined }));
      });
  }

  protected async connect(): Promise<void> {
    const { key } = this.form.controls;
    const errors = proofErrors(this.form.controls, this.shell.mfa());
    this.errors.set(errors);
    this.keyError.set(key.invalid ? { t: 'Paste the key that Hetzner shows once.' } : null);
    if (key.invalid || errors.password || errors.totp) return;
    const body = {
      provider: 'hetzner' as const,
      key: key.value.trim(),
      ...proofOf(this.form.controls),
    };
    const outcome = await this.runner.run({ connect: 'hetzner' }, () =>
      this.api.connect(this.organizationId(), body),
    );
    if (outcome.ok) {
      this.form.reset();
      this.changed.emit(outcome.value);
      return;
    }
    // A one-time password serves once, whatever became of the request.
    this.form.controls.totp.reset('', { emitEvent: false });
    const refused = refusedText(this.runner.problemCode());
    if (!refused) return;
    this.keyError.set(refused);
    this.runner.reset();
  }

  protected async disconnect(): Promise<void> {
    const provider = this.connected();
    if (!provider) return;
    const outcome = await this.runner.run({ disconnect: provider.id }, () =>
      this.api.disconnect(this.organizationId(), provider.id),
    );
    // Somebody else disconnected it first.
    if (outcome.ok || this.runner.status() === 404) this.changed.emit(null);
  }
}
