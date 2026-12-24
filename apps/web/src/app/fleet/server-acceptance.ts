import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';

import { MutationRunner } from '../identity/mutation-runner';
import { ShellContext } from '../shell/shell-context';
import { I18n, T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';
import { recoverOnEdit } from '../workspace/form-recovery';
import { required } from '../workspace/validators';

import { FleetApi, type PairingServer } from './fleet-api';
import { OpenPairings } from './open-pairings';
import type { Text } from './server-view';

type Field = 'code' | 'name' | 'address' | 'password' | 'totp';
type Errors = Partial<Record<Field, Text>>;

/** What the browser can say of the form before sending it. The API decides on the rest. */
const INVALID: Readonly<Record<Field, Text>> = {
  code: { t: 'Type the six letters that your terminal shows.' },
  name: { t: 'Name it with 3 to 40 lowercase letters, digits and hyphens, a letter first.' },
  address: { t: 'This is not an IP address.' },
  password: { t: 'Type your password.' },
  totp: { t: 'Type the code your app shows.' },
};

/** A refusal that one field explains; undefined for the others. */
function refusedField(code: string): Errors | undefined {
  if (code === 'pairing_code_invalid') return { code: INVALID.code };
  if (code === 'node_name_taken') return { name: { t: 'Another server has this name.' } };
  if (code === 'node_name_invalid') return { name: INVALID.name };
  if (code.startsWith('node_public_address'))
    return {
      address: {
        t: 'Enter the public address visitors reach. If this server has none, leave the field empty.',
      },
    };
  return undefined;
}

/**
 * The servers that presented themselves, and the form that accepts one (ADR 0043). The page never
 * has their codes: typing the one a terminal shows proves which server is the person's own.
 */
@Component({
  selector: 'sk-server-acceptance',
  imports: [NgTemplateOutlet, ReactiveFormsModule, Reveal, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ng-template #facts let-server let-short="short">
      <dl class="m-0 [&>div:first-child]:border-t-0">
        @for (fact of describe(server, short); track fact.label) {
          <div
            class="flex items-baseline justify-between gap-4 border-t border-line2 py-2.5 text-[13px]"
          >
            <dt class="shrink-0 text-mute">{{ fact.label | t }}</dt>
            <dd
              class="m-0 min-w-0 text-right break-words text-fg2"
              [class]="fact.mono ? 'font-mono text-[12.5px]' : ''"
            >
              {{ fact.value }}
            </dd>
          </div>
        }
      </dl>
    </ng-template>
    <ng-template #codeField>
      <div class="flex min-w-0 flex-col gap-1.5">
        <label for="pairing-code" class="text-[13px] text-fg">{{
          (firstBoot() ? 'Code of the server' : 'Code shown in your terminal') | t
        }}</label>
        <input
          id="pairing-code"
          class="input max-w-[260px] font-mono text-[22px] tracking-[0.1em] uppercase max-sm:max-w-none"
          [formControl]="form.controls.code"
          maxlength="16"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          aria-describedby="pairing-code-hint pairing-code-error"
          [attr.aria-invalid]="errors().code ? 'true' : null"
        />
        <span id="pairing-code-hint" class="field-hint mt-0">{{
          (firstBoot()
            ? 'Six letters, at the end of /var/log/cloud-init-output.log on the server. They prove that it is yours.'
            : 'Six letters. It proves that this server is yours.'
          ) | t
        }}</span>
        <p id="pairing-code-error" class="field-error mt-0" role="alert">
          @if (errors().code; as error) {
            {{ said(error) }}
          }
        </p>
      </div>
    </ng-template>

    @if (server(); as one) {
      <div
        class="grid grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] gap-8 max-lg:grid-cols-1 max-lg:gap-6"
      >
        <div class="flex min-w-0 flex-col">
          <p class="m-0 pb-4 text-[13.5px] leading-[1.55] text-fg2">
            {{
              (servers().length > 1
                ? 'Your code designates this one. The others will be refused.'
                : 'Check that it is yours.'
              ) | t
            }}
          </p>
          <ng-container *ngTemplateOutlet="facts; context: { $implicit: one, short: false }" />
        </div>
        <form class="flex min-w-0 flex-col gap-4" [formGroup]="form" (ngSubmit)="accept()">
          <ng-container [ngTemplateOutlet]="codeField" />
          <div class="grid grid-cols-2 gap-3 border-t border-line2 pt-4 max-sm:grid-cols-1">
            <div class="flex min-w-0 flex-col gap-1.5">
              <label for="pairing-name" class="text-[12px] text-fg3">{{
                'Name in Shipkeep' | t
              }}</label>
              <input
                id="pairing-name"
                class="input"
                formControlName="name"
                maxlength="40"
                autocomplete="off"
                autocapitalize="none"
                spellcheck="false"
                aria-describedby="pairing-name-hint pairing-name-error"
                [attr.aria-invalid]="errors().name ? 'true' : null"
              />
              <span id="pairing-name-hint" class="field-hint mt-0">{{
                'Lowercase letters, digits and hyphens.' | t
              }}</span>
              <p id="pairing-name-error" class="field-error mt-0" role="alert">
                @if (errors().name; as error) {
                  {{ said(error) }}
                }
              </p>
            </div>
            <div class="flex min-w-0 flex-col gap-1.5">
              <label for="pairing-address" class="text-[12px] text-fg3">{{
                'Public address' | t
              }}</label>
              <input
                id="pairing-address"
                class="input"
                formControlName="address"
                maxlength="45"
                autocomplete="off"
                autocapitalize="none"
                spellcheck="false"
                aria-describedby="pairing-address-hint pairing-address-error"
                [attr.aria-invalid]="errors().address ? 'true' : null"
              />
              <span id="pairing-address-hint" class="field-hint mt-0">{{
                'The one your visitors reach.' | t
              }}</span>
              <p id="pairing-address-error" class="field-error mt-0" role="alert">
                @if (errors().address; as error) {
                  {{ said(error) }}
                }
              </p>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3 border-t border-line2 pt-4 max-sm:grid-cols-1">
            <div class="flex min-w-0 flex-col gap-1.5">
              <label for="pairing-password" class="text-[12px] text-fg3">{{
                'Password' | t
              }}</label>
              <sk-reveal>
                <input
                  id="pairing-password"
                  class="input"
                  type="password"
                  formControlName="password"
                  autocomplete="current-password"
                  aria-describedby="pairing-password-error"
                  [attr.aria-invalid]="errors().password ? 'true' : null"
                />
              </sk-reveal>
              <p id="pairing-password-error" class="field-error mt-0" role="alert">
                @if (errors().password; as error) {
                  {{ said(error) }}
                }
              </p>
            </div>
            @if (shell.mfa() !== false) {
              <div class="flex min-w-0 flex-col gap-1.5">
                <label for="pairing-totp" class="text-[12px] text-fg3">{{
                  'Authentication code' | t
                }}</label>
                <input
                  id="pairing-totp"
                  class="input font-mono"
                  formControlName="totp"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  [required]="shell.mfa() === true"
                  [placeholder]="(shell.mfa() ? 'Required' : 'if enabled') | t"
                  aria-describedby="pairing-totp-error"
                  [attr.aria-invalid]="errors().totp ? 'true' : null"
                />
                <p id="pairing-totp-error" class="field-error mt-0" role="alert">
                  @if (errors().totp; as error) {
                    {{ said(error) }}
                  }
                </p>
              </div>
            }
          </div>
          <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
            {{ 'This server will receive your applications and their secrets.' | t }}
          </p>
          <ng-container [ngTemplateOutlet]="problem" />
          <div class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch">
            <button type="submit" class="btn btn-primary" [disabled]="held()">
              {{ (runner.busy() ? 'Adding…' : 'Add this server') | t }}
            </button>
            <button type="button" class="btn" [disabled]="runner.busy()" (click)="refuse()">
              {{ (servers().length > 1 ? 'Refuse them all' : 'Refuse') | t }}
            </button>
          </div>
        </form>
      </div>
    } @else {
      <form class="flex flex-col gap-5" [formGroup]="form" (ngSubmit)="designate()">
        <p class="m-0 max-w-[760px] text-[13.5px] leading-[1.55] text-fg2">
          {{
            'Several servers answered this command, and only one is yours. The code in your terminal designates it, the others will be refused.'
              | t
          }}
        </p>
        <div class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,300px),1fr))] gap-3.5">
          @for (one of servers(); track one.id) {
            <div class="min-w-0 rounded-xl border border-line px-4 py-1.5">
              <ng-container *ngTemplateOutlet="facts; context: { $implicit: one, short: true }" />
            </div>
          }
        </div>
        <ng-container [ngTemplateOutlet]="codeField" />
        <ng-container [ngTemplateOutlet]="problem" />
        <div class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch">
          <button type="submit" class="btn btn-primary" [disabled]="held()">
            {{ 'Continue' | t }}
          </button>
          <button type="button" class="btn" [disabled]="runner.busy()" (click)="refuse()">
            {{ 'Refuse them all' | t }}
          </button>
        </div>
      </form>
    }
    <ng-template #problem>
      @if (runner.problem(); as text) {
        <div class="alert" role="alert">{{ text | t }}</div>
      }
    </ng-template>
  `,
})
export class ServerAcceptance {
  private readonly api = inject(FleetApi);
  private readonly i18n = inject(I18n);
  protected readonly shell = inject(ShellContext);
  protected readonly runner = inject(MutationRunner);
  private readonly pairings = inject(OpenPairings);
  /** The code of a server that is being created is in its log: there is no terminal to look at. */
  protected readonly firstBoot = computed(() => this.pairings.place() === 'first-boot');
  readonly organizationId = input.required<string>();
  readonly pairingId = input.required<string>();
  readonly servers = input.required<readonly PairingServer[]>();
  /** Something changed on the server's side: read the pairing again. */
  readonly changed = output();
  protected readonly form = new FormGroup({
    code: new FormControl('', {
      nonNullable: true,
      validators: [required, Validators.pattern(/^\s*(?:[A-Za-z][\s\p{Pd}]*){6}$/u)],
    }),
    name: new FormControl('', {
      nonNullable: true,
      validators: [required, Validators.pattern(/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/)],
    }),
    address: new FormControl('', {
      nonNullable: true,
      validators: [Validators.pattern(/^\s*[0-9a-fA-F.:]*\s*$/)],
    }),
    password: new FormControl('', { nonNullable: true, validators: [required] }),
    totp: new FormControl('', { nonNullable: true }),
  });
  private readonly designated = signal<string | null>(null);
  protected readonly server = computed(() => {
    const [first, ...others] = this.servers();
    if (!others.length) return first;
    return this.servers().find(({ id }) => id === this.designated());
  });
  protected readonly errors = signal<Errors>({});
  protected readonly held = computed(() => this.runner.busy() || !!this.runner.cooldown());
  private readonly shown = computed(() => this.server()?.id);

  constructor() {
    recoverOnEdit(this.form, this.runner);
    // A message goes with the value it was about.
    for (const field of Object.keys(this.form.controls) as Field[])
      this.form.controls[field].valueChanges.pipe(takeUntilDestroyed()).subscribe(() => {
        this.errors.update((errors) => ({ ...errors, [field]: undefined }));
      });
    // What the server suggests, once: the pairing is read again every few seconds.
    effect(() => {
      if (!this.shown()) return;
      untracked(() => {
        const server = this.server();
        this.form.patchValue({
          name: server?.suggestedName ?? '',
          address: server?.suggestedPublicAddress ?? '',
        });
      });
    });
  }

  protected describe(
    { sourceAddress, facts }: PairingServer,
    short: boolean,
  ): { label: string; value: string; mono?: boolean }[] {
    const processors = this.i18n.count(facts.processors, '{n} processor', '{n} processors');
    const amount = (bytes: number) => ({ bytes });
    return [
      { label: 'Request received from', value: sourceAddress ?? '—', mono: true },
      { label: 'Name on the machine', value: facts.hostname, mono: true },
      ...(short ? [] : [{ label: 'System', value: `${facts.system}, ${facts.architecture}` }]),
      {
        label: 'Power',
        value: this.i18n.t('{processors}, {memory} of memory', {
          processors,
          memory: amount(facts.memoryBytes),
        }),
      },
      ...(short
        ? []
        : [
            {
              label: 'Disk',
              value: this.i18n.t('{free} free of {total}', {
                free: amount(facts.diskFreeBytes),
                total: amount(facts.diskTotalBytes),
              }),
            },
          ]),
    ];
  }

  /** Says what is wrong with `fields`; true when nothing is. */
  private complete(fields: readonly Field[]): boolean {
    const missing = fields.filter(
      (field) =>
        this.form.controls[field].invalid ||
        (field === 'totp' && this.shell.mfa() === true && !this.form.controls.totp.value.trim()),
    );
    this.errors.set(Object.fromEntries(missing.map((field) => [field, INVALID[field]])));
    return !missing.length;
  }

  protected said({ t, values, count }: Text): string {
    return count ? this.i18n.count(count.n, t, count.other, values) : this.i18n.t(t, values);
  }

  /** What a code that designates no server says. */
  private wrong(attemptsLeft: number | null): void {
    if (!attemptsLeft) {
      this.changed.emit();
      return;
    }
    this.errors.set({
      code: {
        t: 'No server shows this code. {n} attempt left.',
        count: { n: attemptsLeft, other: 'No server shows this code. {n} attempts left.' },
      },
    });
  }

  protected async designate(): Promise<void> {
    if (!this.complete(['code'])) return;
    const { code } = this.form.getRawValue();
    await this.send({ designate: this.pairingId(), code }, async () => {
      const found = await this.api.designateServer(this.organizationId(), this.pairingId(), code);
      if (found.outcome === 'wrong') this.wrong(found.attemptsLeft);
      else this.designated.set(found.serverId);
    });
  }

  protected async accept(): Promise<void> {
    if (!this.complete(['code', 'name', 'address', 'password', 'totp'])) return;
    const { code, name, address, password, totp } = this.form.getRawValue();
    await this.send({ accept: this.pairingId(), code, name, address }, async () => {
      const found = await this.api.acceptServer(this.organizationId(), this.pairingId(), {
        code,
        name,
        publicAddress: address.trim() || null,
        password,
        ...(totp.trim() ? { totp: totp.trim() } : {}),
      });
      if (found.outcome === 'wrong') this.wrong(found.attemptsLeft);
      else this.changed.emit();
    });
  }

  protected async refuse(): Promise<void> {
    await this.send({ refuse: this.pairingId() }, async () => {
      await this.api.refusePairing(this.organizationId(), this.pairingId());
      this.changed.emit();
    });
  }

  private async send(body: unknown, operation: () => Promise<void>): Promise<void> {
    const outcome = await this.runner.run(body, operation);
    if (outcome.ok) return;
    // A one-time password serves once, whatever became of the request.
    this.form.controls.totp.reset('', { emitEvent: false });
    const code = this.runner.problemCode() ?? '';
    const errors = refusedField(code);
    if (errors) this.errors.set(errors);
    // It ended meanwhile: the card says how.
    else if (code === 'pairing_closed') this.changed.emit();
    else return;
    this.runner.reset();
  }
}
