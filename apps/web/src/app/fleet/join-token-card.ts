import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';

import { MutationRunner } from '../identity/mutation-runner';
import { PrivateClipboard } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';
import { recoverOnEdit } from '../workspace/form-recovery';
import { required } from '../workspace/validators';

import { FleetApi, type JoinToken } from './fleet-api';
import { InstallCommand } from './install-command';

/** The agent configuration for a new server (deploy/agent/agent.example.yaml). */
export function agentConfig(token: JoinToken): string {
  return [
    'control_plane:',
    `  address: ${token.gatewayAddress}`,
    `  ca_fingerprint: ${token.caFingerprint}`,
    '  join_token_file: /etc/shipkeep/join-token',
    '',
  ].join('\n');
}

/**
 * Adding a server with a join token: for a script, which cannot type a code, and where the command
 * of a pairing cannot be made, without HTTPS or in a development build.
 */
@Component({
  selector: 'sk-join-token',
  imports: [Icon, ReactiveFormsModule, Reveal, T],
  providers: [MutationRunner, PrivateClipboard],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card flex min-w-0 flex-col gap-3.5 p-5 max-sm:p-4" aria-labelledby="add-title">
      <div class="flex items-center justify-between gap-4">
        <h2 id="add-title" class="text-[15px] font-medium">
          {{ 'Add a server with a token' | t }}
        </h2>
        <button
          type="button"
          class="-mr-1.5 grid size-7 cursor-pointer place-items-center rounded-md text-[16px] text-mute hover:text-fg"
          [attr.aria-label]="'Close' | t"
          (click)="closed.emit()"
        >
          <sk-icon name="x" />
        </button>
      </div>
      @if (issued(); as token) {
        <div class="flex flex-col gap-3">
          <div class="text-[13px] leading-[1.55] text-fg3">
            {{ 'This token is shown once and expires in' | t }}
            <span class="font-mono text-fg">{{ left() }}</span
            >.
            {{ 'Keep it out of your shell history.' | t }}
          </div>
          <div class="flex items-center gap-2 rounded-lg border border-ctl bg-black py-2 pr-2 pl-3">
            <label for="join-token" class="sr-only">{{ 'Join token' | t }}</label>
            <input
              id="join-token"
              class="min-w-0 flex-1 truncate bg-transparent font-mono text-[12.5px] text-fg outline-none"
              readonly
              [value]="token.token"
              autocomplete="off"
              spellcheck="false"
            />
            <button
              type="button"
              class="btn btn-sm rounded-md px-2.5 py-1"
              (click)="copy('token', token.token)"
            >
              {{ 'Copy' | t }}
            </button>
          </div>
          @if (copied() === 'token' && clipboard.message(); as message) {
            <p class="text-[12px] text-mute" role="status">{{ message | t }}</p>
          }
          @if (command(); as install) {
            <div class="text-[12.5px] leading-[1.55] text-fg3">
              {{
                'On a fresh Ubuntu 24.04 server with curl and sudo, run this command, then paste the token when prompted. Docker and Caddy are installed; ports 80 and 443 must be free.'
                  | t
              }}
            </div>
            <pre class="code-box" [attr.aria-label]="'Install command' | t">{{ install }}</pre>
            <div class="flex flex-wrap items-center gap-2.5">
              <button class="btn btn-sm" type="button" (click)="copy('command', install)">
                {{ 'Copy the command' | t }}
              </button>
              @if (copied() === 'command' && clipboard.message(); as message) {
                <span class="text-[12px] text-mute" role="status">{{
                  (message.startsWith('Copied') ? 'Command copied.' : message) | t
                }}</span>
              }
            </div>
            <div class="text-[12px] leading-[1.55] text-mute">
              {{
                'The command checks the installer and agent checksums. The agent checks the fingerprint, enrolls, then deletes the token.'
                  | t
              }}
            </div>
          } @else {
            <div class="text-[12.5px] leading-[1.55] text-fg3" role="status">
              {{
                'The one-command installer needs HTTPS and a production build. Set this server up by hand:'
                  | t
              }}
            </div>
            <ol class="m-0 flex list-none flex-col gap-2.5 p-0 text-[12.5px] text-fg3">
              <li>
                {{ '1. Save the token in /etc/shipkeep/join-token, readable by root only.' | t }}
              </li>
              <li>
                <pre class="code-box">
sudo install -d -m 0700 /etc/shipkeep
sudo install -m 0600 /dev/stdin /etc/shipkeep/join-token</pre>
              </li>
              <li>{{ '2. Write /etc/shipkeep/agent.yaml.' | t }}</li>
              <li>
                <pre class="code-box" aria-label="agent.yaml">{{ config() }}</pre>
              </li>
              <li>
                {{
                  '3. Start shipkeep-agent. It checks the fingerprint, enrolls, then deletes the token.'
                    | t
                }}
              </li>
            </ol>
          }
          <div>
            <button class="btn btn-sm" type="button" (click)="closed.emit()">
              {{ 'Done' | t }}
            </button>
          </div>
        </div>
      } @else {
        <form [formGroup]="join" (ngSubmit)="issue()" class="flex flex-col gap-3">
          <p class="text-[13px] leading-[1.55] text-mute">
            {{ 'Your password is required: the token lets a machine join this organization.' | t }}
          </p>
          <div class="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-2.5">
            <div class="flex flex-col gap-1.5">
              <label for="join-password" class="text-[12px] text-fg3">{{ 'Password' | t }}</label>
              <sk-reveal>
                <input
                  id="join-password"
                  class="input"
                  type="password"
                  formControlName="password"
                  autocomplete="current-password"
                />
              </sk-reveal>
            </div>
            @if (shell.mfa() !== false) {
              <div class="flex flex-col gap-1.5">
                <label for="join-totp" class="text-[12px] text-fg3">{{
                  'Authentication code' | t
                }}</label>
                <input
                  id="join-totp"
                  class="input font-mono"
                  formControlName="totp"
                  inputmode="numeric"
                  autocomplete="one-time-code"
                  [required]="shell.mfa() === true"
                  [placeholder]="(shell.mfa() ? 'Required' : 'if enabled') | t"
                  [attr.aria-describedby]="shell.mfa() ? 'join-totp-hint' : null"
                />
                @if (shell.mfa()) {
                  <span id="join-totp-hint" class="field-hint mt-0">{{
                    'Your account has a second factor: the code your app shows.' | t
                  }}</span>
                }
              </div>
            }
          </div>
          <div>
            <button
              class="btn btn-primary"
              type="submit"
              [disabled]="runner.busy() || !!runner.cooldown() || join.invalid"
            >
              {{ (runner.busy() ? 'Creating…' : 'Create a join token') | t }}
            </button>
          </div>
        </form>
      }
    </section>
  `,
})
export class JoinTokenCard {
  private readonly api = inject(FleetApi);
  private readonly installer = inject(InstallCommand);
  protected readonly shell = inject(ShellContext);
  protected readonly runner = inject(MutationRunner);
  protected readonly clipboard = inject(PrivateClipboard);
  readonly organizationId = input.required<string>();
  readonly closed = output();
  protected readonly issued = signal<JoinToken | null>(null);
  /** The verified install command of the token shown, or null where only the manual setup works. */
  protected readonly command = signal<string | null>(null);
  protected readonly config = computed(() => {
    const token = this.issued();
    return token ? agentConfig(token) : '';
  });
  protected readonly join = new FormGroup({
    password: new FormControl('', { nonNullable: true, validators: [required] }),
    totp: new FormControl('', { nonNullable: true }),
  });
  private readonly now = signal(Date.now());
  protected readonly left = computed(() => {
    const token = this.issued();
    if (!token) return '';
    const seconds = Math.max(0, Math.floor((Date.parse(token.expiresAt) - this.now()) / 1000));
    return `${String(Math.floor(seconds / 60))} min ${String(seconds % 60).padStart(2, '0')} s`;
  });
  /** Which of the two copy buttons was used last: its confirmation shows next to it. */
  protected readonly copied = signal<'token' | 'command' | null>(null);

  constructor() {
    // A code typed before the account was known to have no second factor goes with its field.
    effect(() => {
      if (this.shell.mfa() === false)
        untracked(() => {
          this.join.controls.totp.reset('');
        });
    });
    recoverOnEdit(this.join, this.runner);
    const timer = setInterval(() => {
      this.now.set(Date.now());
    }, 1000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
    });
  }

  protected async copy(target: 'token' | 'command', value: string): Promise<void> {
    this.copied.set(target);
    await this.clipboard.copy(value);
  }

  protected async issue(): Promise<void> {
    const { password, totp } = this.join.getRawValue();
    const code = totp.trim();
    const organizationId = this.organizationId();
    const outcome = await this.runner.run({ joinToken: organizationId }, async () => {
      // Without HTTPS or built artifacts (development) the page falls back to the manual setup.
      const build = await this.installer.load().catch(() => null);
      const token = await this.api.issueJoinToken(organizationId, {
        password,
        ...(code ? { totp: code } : {}),
      });
      // The token exists now and is shown once: an address the command cannot carry (an
      // unbracketed IPv6 literal) falls back to the manual setup instead of losing it.
      let command: string | null = null;
      try {
        command = build?.(token) ?? null;
      } catch {
        command = null;
      }
      return { token, command };
    });
    this.join.reset();
    if (outcome.ok) {
      this.command.set(outcome.value.command);
      this.issued.set(outcome.value.token);
    }
  }
}
