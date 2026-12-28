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

import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { PrivateClipboard } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { FleetApi, type Pairing } from './fleet-api';
import { InstallCommand, type PairingInstall } from './install-command';
import { OpenPairings, type Place } from './open-pairings';
import { ReachCheck } from './reach-check';
import { Said } from './said';
import { GuidedOrder } from './guided-order';
import { ServerAcceptance } from './server-acceptance';
import { ServerCatalogue } from './server-catalogue';
import { ServerCreation } from './server-creation';
import { ServerHosts } from './server-hosts';
import type { ServerOrder } from './server-orders-api';
import { installationRows, overReason, pairingView, reachRow } from './server-pairing-view';
import { ServerReady } from './server-ready';
import { isGuided, isHost, type Purchase } from './server-shops';
import { ServerSteps } from './server-steps';
import type { Text } from './server-view';

const POLL_MS = 2500;
/** The three ways on the card. */
type Way = 'here' | 'create' | 'first-boot';
/** A pairing is deleted some time after its hour: there is nothing left to follow. */
const isGone = (error: unknown): boolean =>
  error instanceof IdentityRequestError && error.status === 404;

/**
 * Adding a server (ADR 0043): a command without a secret, the server that presents itself, its
 * acceptance with the code of its terminal, then its installation until it is ready. Or one that is
 * ordered at a provider (ADR 0044), which its own card then follows.
 */
@Component({
  selector: 'sk-server-pairing',
  imports: [
    GuidedOrder,
    Icon,
    Said,
    ServerAcceptance,
    ServerCatalogue,
    ServerCreation,
    ServerHosts,
    ServerReady,
    ServerSteps,
    T,
  ],
  providers: [MutationRunner, PrivateClipboard, ReachCheck],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card flex min-w-0 flex-col" aria-labelledby="pairing-title">
      <div
        [class]="
          titled() || at() !== null
            ? 'flex flex-wrap items-center justify-between gap-x-5 gap-y-3 border-b border-line2 px-5 py-4 max-sm:px-4'
            : 'contents'
        "
      >
        <h2
          id="pairing-title"
          #title
          tabindex="-1"
          class="text-[15px] font-medium outline-none"
          [class.sr-only]="!titled()"
        >
          {{ heading() | said }}
        </h2>
        <div class="flex items-center gap-4 max-sm:contents">
          @if (at() !== null) {
            <ol
              class="m-0 flex list-none items-center gap-2 p-0 text-[12px] max-sm:w-full"
              [attr.aria-label]="'Steps' | t"
            >
              @for (name of stages(); track name; let i = $index; let last = $last) {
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
        </div>
      </div>
      <div class="p-5 max-sm:p-4">
        <!-- Outside the switch: the choice keeps the keyboard's focus when what follows it changes. -->
        @if (choosing()) {
          <div class="mb-6 flex flex-col gap-5">
            <div
              class="seg self-start max-sm:self-stretch"
              role="group"
              [attr.aria-label]="'Where the server is' | t"
            >
              @for (choice of choices; track choice.key) {
                <button
                  type="button"
                  class="text-[12.5px]! max-sm:flex-1 max-sm:px-1!"
                  [attr.aria-pressed]="way() === choice.key"
                  (click)="choose(choice.key)"
                >
                  @if (choice.short; as short) {
                    <span class="sm:hidden">{{ short | t }}</span>
                  }
                  <span [class.max-sm:hidden]="choice.short">{{ choice.label | t }}</span>
                </button>
              }
            </div>
            @if (stage() !== 'command' && host(); as chosen) {
              <sk-server-hosts [host]="chosen" (chosen)="go($event)" />
            }
          </div>
        }
        @switch (stage()) {
          @case ('hetzner') {
            <sk-server-creation
              [organizationId]="organizationId()"
              (ordered)="ordered.emit($event)"
              (turned)="top()"
            />
          }
          @case ('catalogue') {
            @if (guided(); as host) {
              <sk-server-catalogue [host]="host" (bought)="buy($event)" />
            }
          }
          @case ('command') {
            <div class="flex flex-col gap-4">
              @if (purchase(); as bought) {
                <sk-guided-order [purchase]="bought" (another)="buy(null)" />
              }
              @if (install(); as shown) {
                @if (!purchase()) {
                  <p class="m-0 text-[13.5px] leading-[1.55] text-fg2">
                    {{
                      (firstBoot()
                        ? 'At your provider, choose Ubuntu 24.04 and paste this script where it asks for a first-boot script. It may call it cloud-init or user data.'
                        : 'Run these lines on the server: Ubuntu 24.04, with an account that can use sudo.'
                      ) | t
                    }}
                  </p>
                }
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
              <p class="m-0 text-[13.5px] leading-[1.55] text-fg2">{{ reason() | said }}</p>
              <button type="button" class="btn btn-primary self-start" (click)="another()">
                {{ 'Make another command' | t }}
              </button>
            </div>
          }
          @default {
            <div class="flex max-w-[640px] flex-col gap-4">
              <sk-server-steps [rows]="rows()" />
              @if (stage() === 'joined') {
                <sk-server-ready
                  [organizationId]="organizationId()"
                  (recheck)="ask()"
                  (another)="another()"
                />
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
})
export class ServerPairing {
  private readonly api = inject(FleetApi);
  private readonly installer = inject(InstallCommand);
  private readonly pairings = inject(OpenPairings);
  private readonly i18n = inject(I18n);
  private readonly clipboard = inject(PrivateClipboard);
  private readonly titleElement = viewChild.required<ElementRef<HTMLElement>>('title');
  protected readonly runner = inject(MutationRunner);
  private readonly check = inject(ReachCheck);
  readonly organizationId = input.required<string>();
  /** The pairing to show, from the address of the page; without one, a command is made. */
  readonly pairingId = input<string>();
  readonly opened = output<string>();
  /** There is nothing left to follow. */
  readonly closed = output();
  readonly joined = output();
  /** A server was ordered: its order is followed from now on, not this pairing. */
  readonly ordered = output<ServerOrder>();
  /** The person asked for a token, or this browser cannot make the command. */
  readonly manual = output();

  protected readonly place = this.pairings.place;
  protected readonly pairing = signal<Pairing | null>(null);
  protected readonly unread = signal(false);
  protected readonly view = computed(() => pairingView(this.pairing()));
  /** A server is being chosen or ordered: the command, if there is one, waits for its turn. */
  protected readonly stage = computed(() => {
    const { stage } = this.view();
    if (this.place() === 'hetzner') return 'hetzner';
    return stage === 'command' && this.guided() && !this.purchase() ? 'catalogue' : stage;
  });
  protected readonly choosing = computed(() =>
    ['hetzner', 'catalogue', 'command'].includes(this.stage()),
  );
  /** A server to buy comes before its command. */
  protected readonly stages = computed(() => [
    ...(this.guided() ? ['Server'] : []),
    'Command',
    'Confirmation',
    'Installation',
  ]);
  protected readonly at = computed(() => {
    const at = ['catalogue', 'command', 'presents', 'installing'].indexOf(this.stage());
    return at < 0 ? null : at - (this.guided() ? 0 : 1);
  });
  protected readonly choices: readonly {
    readonly key: Way;
    readonly label: string;
    /** On a phone, where the three share the width. */
    readonly short?: string;
  }[] = [
    { key: 'here', label: 'I have a server' },
    { key: 'create', label: 'Create a server', short: 'Create' },
    { key: 'first-boot', label: 'Another provider' },
  ];
  /** The provider chosen, when the server is created at one that Shipkeep knows. */
  protected readonly host = computed(() => {
    const place = this.place();
    return isHost(place) ? place : null;
  });
  protected readonly guided = computed(() => {
    const place = this.place();
    return isGuided(place) ? place : null;
  });
  /** What was bought at the provider that is shown. */
  protected readonly purchase = computed(() => {
    const bought = this.pairings.bought.of(this.organizationId());
    return bought && bought.host === this.guided() ? bought : null;
  });
  /** No command is needed yet. */
  private readonly shopping = computed(
    () => this.place() === 'hetzner' || (!!this.guided() && !this.purchase()),
  );
  protected readonly way = computed((): Way => {
    const place = this.place();
    return isHost(place) ? 'create' : place;
  });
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
  protected readonly heading = computed((): Text => {
    const { title, accepted } = this.view();
    if (this.stage() === 'hetzner') return { t: 'Add a server' };
    return this.stage() === 'joined' && this.check.closed()
      ? { t: '{name} is ready, but closed to visitors', values: { name: accepted?.name ?? '' } }
      : title;
  });
  /** Until a server presents itself, the title of the page says it all. */
  protected readonly titled = computed(() => !this.choosing());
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
          reachRow(this.check.reach(), accepted.publicAddress),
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
      if (!this.pairing()?.id || this.settled() || this.shopping()) return;
      const timer = setInterval(() => void this.read(), POLL_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
    effect(() => {
      if (!this.settled()) return;
      untracked(() => {
        this.pairings.forget(this.organizationId());
        // The next server is another purchase; a command that is over needs a new one.
        if (this.stage() === 'joined') this.pairings.bought.set(this.organizationId(), null);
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

  /** Shows the pairing asked for, the one this tab left open, or a new one. */
  private async start(organizationId: string, id: string | undefined): Promise<void> {
    const revision = ++this.#revision;
    this.pairing.set(null);
    this.check.reset();
    this.unread.set(false);
    this.clipboard.reset();
    this.runner.reset();
    // An address that names a pairing shows it, whatever was chosen last.
    if (id && this.shopping()) this.place.set('here');
    // Ordering at Hetzner opens a pairing of its own, and a server to buy has no use for one yet.
    if (this.shopping()) return;
    const known = id ?? this.pairings.last(organizationId);
    if (known) {
      const found = await this.api
        .pairing(organizationId, known)
        .catch((error: unknown) => (isGone(error) ? ('gone' as const) : null));
      if (revision !== this.#revision) return;
      const pairing = found === 'gone' ? null : found;
      const stage = pairing && pairingView(pairing).stage;
      // One that is over is worth showing only to who asks for it.
      if (pairing && (id || (stage !== 'joined' && stage !== 'over'))) {
        this.adopt(pairing);
        return;
      }
      this.pairings.forget(organizationId);
      // Its server joined while no card followed it, or its hour is long past: another purchase.
      if (stage === 'joined' || found === 'gone') this.pairings.bought.set(organizationId, null);
      if (this.shopping()) return;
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
      if (isGone(error)) this.closed.emit();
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
    if (nodeId) await this.check.ask(this.organizationId(), nodeId);
  }

  protected lines(install: PairingInstall): string {
    return this.firstBoot() ? install.firstBoot : install.command;
  }
  protected choose(way: Way): void {
    if (way !== this.way()) this.go(way === 'create' ? 'hetzner' : way);
  }
  protected go(place: Place): void {
    this.proceed(() => {
      this.place.set(place);
    });
  }
  /** The server is bought there, or another one is to be chosen (null). */
  protected buy(purchase: Purchase | null): void {
    this.proceed(() => {
      this.pairings.bought.set(this.organizationId(), purchase);
    });
    this.top();
  }
  /** Makes the command when its turn comes, unless there is one already. */
  private proceed(change: () => void): void {
    const shopping = this.shopping();
    change();
    this.clipboard.reset();
    if (shopping && !this.shopping() && !this.pairing())
      void this.start(this.organizationId(), undefined);
  }
  protected top(): void {
    this.titleElement().nativeElement.focus();
  }
  protected copy(command: string): Promise<void> {
    return this.clipboard.copy(command);
  }
}
