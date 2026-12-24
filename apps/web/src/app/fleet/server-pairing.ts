import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  type ElementRef,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { PrivateClipboard } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { FleetApi, type NodeReachability, type Pairing } from './fleet-api';
import { InstallCommand, type PairingInstall } from './install-command';
import { OpenPairings, type Place } from './open-pairings';
import { ServerAcceptance } from './server-acceptance';
import { installationRows, overReason, pairingView, reachRow } from './server-pairing-view';
import type { Text } from './server-view';

const POLL_MS = 2500;

/**
 * Adding a server (ADR 0043): a command without a secret, the server that presents itself, its
 * acceptance with the code of its terminal, then its installation until it is ready.
 */
@Component({
  selector: 'sk-server-pairing',
  imports: [Icon, RouterLink, ServerAcceptance, T],
  providers: [MutationRunner, PrivateClipboard],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card flex min-w-0 flex-col" aria-labelledby="pairing-title">
      <div
        class="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 border-b border-line2 px-5 py-4 max-sm:px-4"
      >
        <h2 id="pairing-title" #title tabindex="-1" class="text-[15px] font-medium outline-none">
          {{ said(heading()) }}
        </h2>
        <div class="flex items-center gap-4 max-sm:contents">
          @if (at() !== null) {
            <ol
              class="m-0 flex list-none items-center gap-2 p-0 text-[12px] max-sm:order-1 max-sm:w-full"
              [attr.aria-label]="'Steps' | t"
            >
              @for (name of stages; track name; let i = $index; let last = $last) {
                <li
                  class="flex items-center gap-2"
                  [class]="i === at() ? 'text-fg' : i < at()! ? 'text-fg3' : 'text-dim'"
                  [attr.aria-current]="i === at() ? 'step' : null"
                >
                  <span
                    class="grid size-[18px] place-items-center rounded-full border text-[10.5px]"
                    [class]="
                      i === at()
                        ? 'border-paper bg-paper text-black'
                        : i < at()!
                          ? 'border-ctl2 text-fg3'
                          : 'border-ctl text-dim'
                    "
                  >
                    @if (i < at()!) {
                      <sk-icon name="check" class="text-[11px]" />
                    } @else {
                      {{ i + 1 }}
                    }
                  </span>
                  <span [class.max-sm:sr-only]="i !== at()">{{ name | t }}</span>
                  @if (!last) {
                    <span class="h-px w-5 bg-ctl2 max-sm:w-3" aria-hidden="true"></span>
                  }
                </li>
              }
            </ol>
          }
          <button
            type="button"
            class="-mr-1.5 grid size-7 cursor-pointer place-items-center rounded-md text-[16px] text-mute hover:text-fg"
            [attr.aria-label]="'Close' | t"
            (click)="closed.emit()"
          >
            <sk-icon name="x" />
          </button>
        </div>
      </div>
      <div class="p-5 max-sm:p-4">
        @switch (stage()) {
          @case ('command') {
            <div class="flex flex-col gap-4">
              @if (install(); as shown) {
                <div
                  class="seg self-start max-sm:self-stretch"
                  role="group"
                  [attr.aria-label]="'Where the command runs' | t"
                >
                  @for (choice of places; track choice.key) {
                    <button
                      type="button"
                      class="text-[12.5px]! max-sm:flex-1"
                      [attr.aria-pressed]="place() === choice.key"
                      (click)="choose(choice.key)"
                    >
                      {{ choice.label | t }}
                    </button>
                  }
                </div>
                <p class="m-0 text-[13.5px] leading-[1.55] text-fg2">
                  {{
                    (firstBoot()
                      ? 'At your provider, choose Ubuntu 24.04 and paste this script where it asks for a first-boot script. It may call it cloud-init or user data.'
                      : 'Run these lines on the server: Ubuntu 24.04, with an account that can use sudo.'
                    ) | t
                  }}
                </p>
                <pre
                  class="code-box"
                  tabindex="0"
                  role="region"
                  [attr.aria-label]="(firstBoot() ? 'First-boot script' : 'Install command') | t"
                  >{{ lines(shown) }}</pre>
                <div
                  class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch"
                >
                  <button type="button" class="btn btn-primary" (click)="copy(lines(shown))">
                    {{ (firstBoot() ? 'Copy the script' : 'Copy the command') | t }}
                  </button>
                  <a class="btn" [href]="shown.script" target="_blank" rel="noopener">{{
                    (firstBoot() ? 'Read what it runs' : 'Read the script') | t
                  }}</a>
                  <span class="text-[12.5px] text-mute sm:ml-1.5" role="status">
                    @if (copyMessage(); as message) {
                      {{ message | t }}
                    } @else {
                      {{ 'No secret in it. It works until {time}.' | t: { time: until() } }}
                    }
                  </span>
                </div>
                <div
                  class="grid grid-cols-2 gap-x-8 gap-y-5 border-t border-line2 pt-4 text-[13px] leading-[1.55] max-md:grid-cols-1"
                >
                  @for (part of explained(); track part.title) {
                    <div>
                      <div class="text-fg">{{ part.title | t }}</div>
                      <ul class="m-0 mt-1.5 flex list-none flex-col gap-1 p-0 text-mute">
                        @for (line of part.lines; track line) {
                          <li>{{ line | t }}</li>
                        }
                      </ul>
                    </div>
                  }
                </div>
              } @else if (pairing()) {
                <p class="m-0 text-[13.5px] leading-[1.55] text-fg2">
                  {{
                    'The command was shown when it was made. It works until {time}, on a server where you still have it.'
                      | t: { time: until() }
                  }}
                </p>
                <button type="button" class="btn self-start" (click)="another()">
                  {{ 'Make another command' | t }}
                </button>
              }
              @if (runner.problem(); as problem) {
                <div class="alert" role="alert">{{ problem | t }}</div>
                <button
                  type="button"
                  class="btn self-start"
                  [disabled]="!!runner.cooldown()"
                  (click)="another()"
                >
                  {{ 'Try again' | t }}
                </button>
              } @else {
                <div class="flex items-start gap-3 rounded-xl border border-line px-4 py-3.5">
                  <span class="spinner mt-[2px] text-[16px]" aria-hidden="true"></span>
                  <div class="min-w-0 text-[13px] leading-[1.5]">
                    <div class="text-fg">
                      {{ (pairing() ? 'Waiting for the server' : 'Preparing the command…') | t }}
                    </div>
                    @if (pairing()) {
                      <div class="text-mute">
                        {{
                          (firstBoot()
                            ? 'It appears here once your provider created it and it started.'
                            : 'It appears here as soon as the command runs.'
                          ) | t
                        }}
                      </div>
                    }
                  </div>
                </div>
              }
              <button
                type="button"
                class="cursor-pointer self-start text-[12.5px] text-mute underline decoration-ctl2 underline-offset-4 hover:text-fg"
                (click)="manual.emit()"
              >
                {{ 'Use a token instead' | t }}
              </button>
            </div>
          }
          @case ('presents') {
            <sk-server-acceptance
              [organizationId]="organizationId()"
              [pairingId]="pairing()!.id"
              [servers]="view().waiting"
              (changed)="read()"
            />
          }
          @case ('over') {
            <div class="flex max-w-[640px] flex-col gap-4">
              <p class="m-0 text-[13.5px] leading-[1.55] text-fg2">{{ said(reason()) }}</p>
              <button type="button" class="btn btn-primary self-start" (click)="another()">
                {{ 'Make another command' | t }}
              </button>
            </div>
          }
          @default {
            <div class="flex max-w-[640px] flex-col gap-4">
              <ol class="m-0 flex list-none flex-col p-0" aria-live="polite">
                @for (row of rows(); track row.text.t) {
                  <li class="flex items-start gap-3 py-[9px]">
                    <span class="mt-[2px] flex text-[15px]">
                      @switch (row.state) {
                        @case ('done') {
                          <sk-icon name="check" class="text-green" />
                        }
                        @case ('now') {
                          <span class="spinner" aria-hidden="true"></span>
                        }
                        @case ('stopped') {
                          <sk-icon name="x" class="text-rose" />
                        }
                        @case ('warning') {
                          <sk-icon name="alert-triangle" class="text-amber" />
                        }
                        @default {
                          <span class="grid size-[15px] place-items-center"
                            ><span class="size-1.5 rounded-full bg-ctl2"></span
                          ></span>
                        }
                      }
                    </span>
                    <div
                      class="min-w-0 text-[13.5px]"
                      [class]="
                        row.state === 'todo'
                          ? 'text-dim'
                          : row.state === 'stopped'
                            ? 'text-rose'
                            : 'text-fg'
                      "
                    >
                      {{ said(row.text) }}
                      @if (row.detail; as detail) {
                        <div class="mt-0.5 text-[12.5px] leading-[1.5] text-mute">
                          {{ said(detail) }}
                        </div>
                      }
                    </div>
                  </li>
                }
              </ol>
              @if (stage() === 'joined') {
                <div
                  class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch"
                >
                  @if (closedToVisitors()) {
                    <button type="button" class="btn btn-primary" (click)="ask()">
                      {{ 'Check again' | t }}
                    </button>
                  }
                  <a
                    class="btn"
                    [class.btn-primary]="!closedToVisitors()"
                    [routerLink]="['/orgs', organizationId(), 'new']"
                    >{{ 'Deploy an application' | t }}</a
                  >
                  @if (!closedToVisitors()) {
                    <button type="button" class="btn" (click)="another()">
                      {{ 'Add another server' | t }}
                    </button>
                  }
                </div>
              } @else {
                @if (stopped()) {
                  <div class="flex flex-wrap items-center gap-2.5">
                    @if (install(); as shown) {
                      <button type="button" class="btn btn-primary" (click)="copy(shown.command)">
                        {{ 'Copy the command' | t }}
                      </button>
                    }
                    <span class="text-[12.5px] text-mute" role="status">
                      @if (copyMessage(); as message) {
                        {{ message | t }}
                      } @else {
                        {{ 'It works until {time}.' | t: { time: until() } }}
                      }
                    </span>
                  </div>
                } @else {
                  <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
                    {{ 'You can close this page: the installation continues on the server.' | t }}
                  </p>
                }
                @if (runner.problem(); as problem) {
                  <div class="alert" role="alert">{{ problem | t }}</div>
                }
                <button
                  type="button"
                  class="cursor-pointer self-start text-[12.5px] text-mute underline decoration-ctl2 underline-offset-4 hover:text-fg"
                  [disabled]="runner.busy()"
                  (click)="refuse()"
                >
                  {{ 'This is not my server: refuse it' | t }}
                </button>
              }
            </div>
          }
        }
        @if (unread()) {
          <p class="m-0 mt-4 text-[12.5px] text-mute" role="status">
            {{ 'The control plane does not answer. This page keeps asking.' | t }}
          </p>
        }
      </div>
    </section>
  `,
  styles: `
    .spinner {
      display: inline-block;
      width: 1em;
      height: 1em;
      flex-shrink: 0;
      border: 0.12em solid currentColor;
      border-right-color: transparent;
      border-radius: 50%;
      animation: turn 1s linear infinite;
    }
    @keyframes turn {
      to {
        transform: rotate(1turn);
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .spinner {
        animation: none;
      }
    }
  `,
})
export class ServerPairing {
  private readonly api = inject(FleetApi);
  private readonly installer = inject(InstallCommand);
  private readonly pairings = inject(OpenPairings);
  private readonly i18n = inject(I18n);
  private readonly clipboard = inject(PrivateClipboard);
  private readonly titleElement = viewChild.required<ElementRef<HTMLElement>>('title');
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  /** The pairing to show, from the address of the page; without one, a command is made. */
  readonly pairingId = input<string>();
  readonly opened = output<string>();
  readonly closed = output();
  readonly joined = output();
  /** The person asked for a token, or this browser cannot make the command. */
  readonly manual = output();

  protected readonly pairing = signal<Pairing | null>(null);
  protected readonly unread = signal(false);
  private readonly reach = signal<NodeReachability | null | undefined>(undefined);
  protected readonly view = computed(() => pairingView(this.pairing()));
  protected readonly stage = computed(() => this.view().stage);
  protected readonly stages = ['Command', 'Confirmation', 'Installation'];
  protected readonly at = computed(() => {
    const at = ['command', 'presents', 'installing'].indexOf(this.stage());
    return at < 0 ? null : at;
  });
  protected readonly places: readonly { readonly key: Place; readonly label: string }[] = [
    { key: 'here', label: 'Existing server' },
    { key: 'first-boot', label: 'Server to create' },
  ];
  protected readonly place = this.pairings.place;
  protected readonly firstBoot = computed(() => this.place() === 'first-boot');
  protected readonly explained = computed(() => [
    this.firstBoot()
      ? {
          title: 'Where you read the code',
          lines: [
            'On the server: sudo tail /var/log/cloud-init-output.log',
            'Often in the console of your provider’s site too.',
            'Nothing is installed before you type it here.',
          ],
        }
      : {
          title: 'What the command does',
          lines: [
            'It downloads the script and checks its fingerprint.',
            'The script examines the server, then waits for your confirmation here.',
            'Nothing is installed before.',
          ],
        },
    {
      title: 'What is installed then',
      lines: [
        'Docker and Caddy, from their official repositories.',
        'BuildKit, which builds your applications.',
        'The Shipkeep agent. The panel has no SSH access.',
      ],
    },
  ]);
  protected readonly install = computed(() => {
    const id = this.pairing()?.id;
    return id ? this.pairings.install(this.organizationId(), id) : null;
  });
  protected readonly until = computed(() => this.i18n.date(this.pairing()?.expiresAt, 'shortTime'));
  protected readonly stopped = computed(
    () => this.stage() === 'installing' && !!this.view().accepted?.stopped,
  );
  protected readonly closedToVisitors = computed(() => this.reach()?.state === 'closed');
  protected readonly heading = computed((): Text => {
    const { title, accepted } = this.view();
    return this.stage() === 'joined' && this.closedToVisitors()
      ? { t: '{name} is ready, but closed to visitors', values: { name: accepted?.name ?? '' } }
      : title;
  });
  protected readonly reason = computed((): Text => {
    const pairing = this.pairing();
    return pairing ? overReason(pairing) : { t: '' };
  });
  protected readonly rows = computed(() => {
    const { accepted } = this.view();
    if (!accepted) return [];
    return this.stage() === 'joined'
      ? [
          { state: 'done' as const, text: { t: 'Agent connected' } },
          reachRow(this.reach(), accepted.publicAddress),
        ]
      : installationRows(accepted);
  });
  /** The clipboard speaks of secrets elsewhere; there is none here. */
  protected readonly copyMessage = computed(() => {
    const message = this.clipboard.message();
    if (!message?.startsWith('Copied')) return message;
    return this.firstBoot() ? 'Script copied.' : 'Command copied.';
  });
  private readonly nodeId = computed(() => this.view().accepted?.nodeId ?? null);
  private readonly settled = computed(() => ['joined', 'over'].includes(this.stage()));
  #revision = 0;
  #failures = 0;

  constructor() {
    effect(() => {
      const organizationId = this.organizationId();
      const id = this.pairingId();
      untracked(() => {
        if (id && id === this.pairing()?.id) return;
        void this.start(organizationId, id);
      });
    });
    effect((onCleanup) => {
      if (!this.pairing()?.id || this.settled()) return;
      const timer = setInterval(() => void this.read(), POLL_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
    effect(() => {
      if (!this.settled()) return;
      untracked(() => {
        this.pairings.forget(this.organizationId());
      });
    });
    effect(() => {
      if (!this.nodeId()) return;
      untracked(() => {
        this.joined.emit();
        void this.ask();
      });
    });
    // Whoever asked for this card starts reading at its title.
    effect(() => {
      this.titleElement().nativeElement.focus({ preventScroll: true });
    });
  }

  protected said({ t, values, count }: Text): string {
    return count ? this.i18n.count(count.n, t, count.other, values) : this.i18n.t(t, values);
  }

  /** Shows the pairing asked for, the one this tab left open, or a new one. */
  private async start(organizationId: string, id: string | undefined): Promise<void> {
    const revision = ++this.#revision;
    this.pairing.set(null);
    this.reach.set(undefined);
    this.unread.set(false);
    this.clipboard.reset();
    this.runner.reset();
    const known = id ?? this.pairings.last(organizationId);
    if (known) {
      const pairing = await this.api.pairing(organizationId, known).catch(() => null);
      if (revision !== this.#revision) return;
      // One that is over is worth showing only to who asks for it.
      if (pairing && (id || !['joined', 'over'].includes(pairingView(pairing).stage))) {
        this.adopt(pairing);
        return;
      }
      this.pairings.forget(organizationId);
    }
    await this.open(organizationId, revision);
  }

  private adopt(pairing: Pairing): void {
    this.pairing.set(pairing);
    if (pairing.id !== this.pairingId()) this.opened.emit(pairing.id);
  }

  private async open(organizationId: string, revision: number): Promise<void> {
    // Checked first: a pairing whose command cannot be made would serve nobody.
    const build = await this.installer.pairing().catch(() => null);
    if (revision !== this.#revision) return;
    if (!build) {
      this.manual.emit();
      return;
    }
    const outcome = await this.runner.run({ pairing: organizationId }, async () => {
      const opened = await this.api.openPairing(organizationId);
      return { opened, install: await build(opened) };
    });
    if (!outcome.ok || revision !== this.#revision) return;
    const { opened, install } = outcome.value;
    this.pairings.keep(organizationId, { id: opened.id, install });
    this.adopt({
      id: opened.id,
      state: 'open',
      expiresAt: opened.expiresAt,
      attemptsLeft: 5,
      servers: [],
    });
  }

  /** A new command. One that no server answered ends: it would only wait for a stranger. */
  protected another(): void {
    const organizationId = this.organizationId();
    const pairing = this.pairing();
    if (pairing && this.stage() === 'command')
      void this.api.refusePairing(organizationId, pairing.id).catch(() => undefined);
    this.pairings.forget(organizationId);
    void this.start(organizationId, undefined);
  }

  protected async read(): Promise<void> {
    const id = this.pairing()?.id;
    if (!id) return;
    const revision = this.#revision;
    try {
      const pairing = await this.api.pairing(this.organizationId(), id);
      if (revision !== this.#revision) return;
      this.#failures = 0;
      this.unread.set(false);
      this.pairing.set(pairing);
    } catch (error: unknown) {
      if (revision !== this.#revision) return;
      // A pairing is deleted some time after its hour: there is nothing left to follow.
      if (error instanceof IdentityRequestError && error.status === 404) this.closed.emit();
      else if (++this.#failures > 1) this.unread.set(true);
    }
  }

  protected async refuse(): Promise<void> {
    const id = this.pairing()?.id;
    if (!id) return;
    const outcome = await this.runner.run({ refuse: id }, () =>
      this.api.refusePairing(this.organizationId(), id),
    );
    // It joined just before: the card says so, and its page removes it.
    if (!outcome.ok && this.runner.problemCode() === 'pairing_joined') this.runner.reset();
    await this.read();
  }

  /** Asks whether visitors reach the server that joined (#973). */
  protected async ask(): Promise<void> {
    const nodeId = this.nodeId();
    if (!nodeId) return;
    const revision = this.#revision;
    this.reach.set(undefined);
    const reach = await this.api.checkReachability(this.organizationId(), nodeId).catch(() => null);
    if (revision === this.#revision) this.reach.set(reach);
  }

  protected lines(install: PairingInstall): string {
    return this.firstBoot() ? install.firstBoot : install.command;
  }
  protected choose(place: Place): void {
    this.place.set(place);
    this.clipboard.reset();
  }
  protected copy(command: string): Promise<void> {
    return this.clipboard.copy(command);
  }
}
