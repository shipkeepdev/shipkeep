import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import { BLUE, GREEN } from '../dashboard/format';
import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { I18n, LocalDate, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { controlPlaneView, upgradeRefusal } from './control-plane-view';
import { type ControlPlane, FleetApi, type FleetNode } from './fleet-api';

/** How often an upgrade under way is read again, and the page otherwise. */
export const UPGRADE_POLL_MS = 5_000;
export const IDLE_POLL_MS = 30_000;
/**
 * Reads the interface answers before the page comes back, when the server has not said that it is
 * done: its proxy may still be started again, and a page loaded then would find nothing.
 */
export const SETTLED_READS = 6;

const UPGRADE_COMMAND = 'sudo bash shipkeep-control-plane/upgrade.sh --dir /opt/shipkeep';
const JOURNAL_COMMAND = 'sudo journalctl -u shipkeep-upgrade';

/**
 * The control plane's own upgrade, on the page of the server it runs on (ADR 0028, section 3): the
 * version that runs, the newer one with the button and its confirmation for an owner, and how the
 * last upgrade ended. While it runs, the interface closes: the page says so, waits for the control
 * plane to answer, then loads itself again, since its files are those of the version before.
 */
@Component({
  selector: 'sk-control-plane-upgrades',
  imports: [ConfirmByName, Icon, LocalDate, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4', '[hidden]': "view().kind === 'hidden'" },
  template: `
    @let v = view();
    @if (v.kind !== 'hidden') {
      <section
        class="card flex flex-col gap-3 px-5 py-4"
        aria-labelledby="control-plane-title"
        [attr.aria-busy]="v.kind === 'upgrading' || runner.busy()"
      >
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="flex min-w-0 flex-[1_1_320px] flex-col gap-1">
            <h2 id="control-plane-title" class="text-[14px] font-medium">
              {{ 'Control plane' | t }}
            </h2>
            @if (v.kind === 'upgrading') {
              <p class="text-[12.5px] leading-[1.55] text-fg3" role="status">
                @if (v.closed) {
                  {{
                    'The interface is closed while the server starts Shipkeep {version}. Keep this page open: it comes back by itself. Applications keep running.'
                      | t: { version: v.version }
                  }}
                } @else {
                  {{
                    'Upgrading Shipkeep to {version}. The interface closes for a minute or two, and this page comes back by itself. Applications keep running.'
                      | t: { version: v.version }
                  }}
                }
              </p>
            } @else {
              <p class="text-[12.5px] leading-[1.55] text-fg3">
                @if (v.development) {
                  {{ 'This is a development build: it has no release to go to.' | t }}
                } @else if (v.release; as release) {
                  {{
                    'This server runs Shipkeep {running}. Version {version} is available.'
                      | t: { running: v.running, version: release.version }
                  }}
                  <a
                    [href]="release.notesUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="inline-flex items-center gap-1 text-fg2 underline hover:text-fg"
                    >{{ 'What it changes' | t }}<sk-icon name="external-link" class="text-[12px]"
                  /></a>
                } @else if (v.releasesRead) {
                  {{
                    'This server runs Shipkeep {running}, the newest version.'
                      | t: { running: v.running }
                  }}
                } @else {
                  {{
                    'This server runs Shipkeep {running}. Whether there is a newer version could not be read from GitHub.'
                      | t: { running: v.running }
                  }}
                }
              </p>
            }
          </div>
          @if (v.kind === 'upgrading') {
            <span class="pill"
              ><span class="dot" [style.background]="blue"></span>{{ 'upgrading' | t }}</span
            >
          } @else if (v.release && !v.obstacle && role() === 'owner') {
            <button
              type="button"
              class="btn btn-sm btn-primary"
              [attr.aria-disabled]="confirming() ? 'true' : null"
              (click)="ask(v.release.version)"
            >
              {{ 'Upgrade to {version}' | t: { version: v.release.version } }}
            </button>
          }
        </div>

        @if (v.kind === 'upgrading' && v.slow) {
          <p class="text-[12px] leading-[1.55] text-mute">
            {{ 'It takes longer than usual. On the server, this command says where it is:' | t }}
          </p>
          <pre class="code-box" [attr.aria-label]="'Command' | t">{{ journal }}</pre>
        }

        @if (v.kind === 'idle') {
          @if (v.end; as end) {
            <div class="alert flex-col gap-1" role="alert">
              <span class="font-medium text-fg">{{
                end.title | t: { version: end.version, running: v.running }
              }}</span>
              @if (end.why; as why) {
                <span>{{ why | t: { version: end.version, running: v.running } }}</span>
              }
              @if (end.detail; as detail) {
                <span>{{ 'Reason: {reason}.' | t: { reason: (detail | t) } }}</span>
              }
            </div>
            @if (end.run === 'byHand') {
              <p class="text-[12px] leading-[1.55] text-mute">
                {{
                  'Download the bundle of {version} on the server and check its signature, as the guide shows. Then run, from the same directory:'
                    | t: { version: end.version }
                }}
              </p>
              <pre class="code-box" [attr.aria-label]="'Command' | t">{{ upgrade }}</pre>
              <a
                [href]="guide(end.version)"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1 self-start text-[12px] text-fg2 underline hover:text-fg"
                >{{ 'How to upgrade on the server' | t
                }}<sk-icon name="external-link" class="text-[12px]"
              /></a>
            } @else if (end.run === 'journal') {
              <p class="text-[12px] leading-[1.55] text-mute">
                {{ 'On the server, this command shows what happened:' | t }}
              </p>
              <pre class="code-box" [attr.aria-label]="'Command' | t">{{ journal }}</pre>
            }
          } @else if (v.upgradedAt) {
            <p class="flex items-center gap-2 text-[12px] text-mute" role="status">
              <span class="dot" [style.background]="green"></span
              >{{
                'Upgraded to {version} on {date}.'
                  | t: { version: v.running, date: (v.upgradedAt | localDate: 'mediumDate') }
              }}
            </p>
          }
          @if (v.release) {
            @if (v.obstacle; as obstacle) {
              <p class="text-[12px] leading-[1.55] text-mute">{{ obstacle | t }}</p>
            } @else if (role() && role() !== 'owner') {
              <p class="text-[12px] leading-[1.55] text-mute">
                {{ 'Only an owner of this organization can upgrade it.' | t }}
              </p>
            }
          }
          @if (refusal() ?? runner.problem(); as problem) {
            <p class="alert" role="alert">{{ problem | t }}</p>
          }
        }
      </section>

      @if (v.kind === 'idle' && confirming(); as version) {
        <sk-confirm-by-name
          [heading]="i18n.t('Upgrade Shipkeep to {version}', { version })"
          [resourceName]="node().name"
          [fieldLabel]="i18n.t('Server name')"
          [actionLabel]="i18n.t('Upgrade')"
          [busyLabel]="i18n.t('Starting…')"
          [keepLabel]="i18n.t('Not now')"
          [typeLabel]="i18n.t('Type the name of this server to confirm:')"
          [busy]="runner.busy()"
          [blocked]="!!runner.cooldown()"
          (confirmed)="start(version, $event)"
          (cancelled)="cancel()"
        >
          <p>
            {{
              'The interface closes for a minute or two. Applications keep running, and this page comes back by itself.'
                | t
            }}
          </p>
          <p class="my-2">
            {{
              'Shipkeep checks {version} before anyone uses it. If it does not work, {running} comes back by itself, with everything it has now.'
                | t: { version, running: v.running }
            }}
          </p>
        </sk-confirm-by-name>
      }
    }
  `,
})
export class ControlPlaneUpgrades {
  private readonly api = inject(FleetApi);
  private readonly shell = inject(ShellContext);
  private readonly document = inject(DOCUMENT);
  protected readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  protected readonly blue = BLUE;
  protected readonly green = GREEN;
  protected readonly upgrade = UPGRADE_COMMAND;
  protected readonly journal = JOURNAL_COMMAND;
  readonly organizationId = input.required<string>();
  /** The server of the page. */
  readonly node = input.required<FleetNode>();

  private readonly overview = signal<ControlPlane | null>(null);
  /** The interface stopped answering during an upgrade, and the page has not come back yet. */
  private readonly closed = signal(false);
  private readonly now = signal(Date.now());
  /** The release being confirmed. */
  protected readonly confirming = signal<string | null>(null);
  /** Why the last request was refused, when the API said why. */
  protected readonly refusal = signal<string | null>(null);
  /** Null until it is known: neither the button nor its absence is explained before that. */
  protected readonly role = computed(() => this.shell.roleIn(this.organizationId()));
  private readonly nodeId = computed(() => this.node().id);
  protected readonly view = computed(() =>
    controlPlaneView(this.overview(), this.nodeId(), this.closed(), this.now()),
  );
  private readonly upgrading = computed(() => this.view().kind === 'upgrading');
  #revision = 0;
  #reading = false;
  #answers = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      this.nodeId();
      untracked(() => {
        // Nothing of another organization's control plane stays on screen.
        this.overview.set(null);
        this.closed.set(false);
        this.cancel();
        void this.load();
      });
    });
    effect((onCleanup) => {
      const timer = setInterval(
        () => void this.poll(),
        this.upgrading() ? UPGRADE_POLL_MS : IDLE_POLL_MS,
      );
      onCleanup(() => {
        clearInterval(timer);
      });
    });
  }

  protected ask(version: string): void {
    // The button stays in reach while the name is asked for: the focus goes back to it.
    if (this.confirming()) return;
    this.refusal.set(null);
    this.runner.reset();
    this.confirming.set(version);
  }

  protected cancel(): void {
    this.confirming.set(null);
    this.refusal.set(null);
    this.runner.reset();
  }

  protected async start(version: string, name: string): Promise<void> {
    const organizationId = this.organizationId();
    const nodeId = this.nodeId();
    this.refusal.set(null);
    const outcome = await this.runner.run({ controlPlane: nodeId, version, name }, async () => {
      try {
        const token = await this.api.confirmControlPlaneUpgrade(organizationId, nodeId, name);
        await this.api.upgradeControlPlane(organizationId, version, token);
      } catch (error: unknown) {
        if (error instanceof IdentityRequestError)
          this.refusal.set(upgradeRefusal(error.problem?.code));
        throw error;
      }
    });
    if (organizationId !== this.organizationId() || nodeId !== this.nodeId()) return;
    if (outcome.ok || this.refusal()) this.confirming.set(null);
    // A refusal the API explained is settled by reading the state again, not by a restart. An answer
    // that was lost is too: the upgrade it asked for shows there.
    if (!outcome.ok && this.refusal()) this.runner.reset();
    await this.load();
  }

  /** Reads the state; a failed read keeps what is shown, and a stale one is dropped. */
  private async load(): Promise<void> {
    const revision = ++this.#revision;
    try {
      const overview = await this.api.controlPlane(this.organizationId());
      if (revision !== this.#revision) return;
      this.now.set(Date.now());
      this.overview.set(overview);
    } catch {
      // The page has its own errors; without this card it says nothing of the control plane.
    }
  }

  private async poll(): Promise<void> {
    // A request may take longer than the time between two of them.
    if (this.#reading) return;
    if (!this.upgrading()) return this.load();
    this.#reading = true;
    const revision = ++this.#revision;
    this.now.set(Date.now());
    try {
      // A version being checked answers this one alone: the next read says whether it is open.
      if (this.closed()) await this.api.health();
      const overview = await this.api.controlPlane(this.organizationId());
      if (revision !== this.#revision) return;
      // Closed and opened again between two reads: another version answers.
      if (!this.closed() && overview.version === this.overview()?.version) {
        this.overview.set(overview);
        return;
      }
      this.closed.set(true);
      const upgrade = overview.machine?.upgrade;
      if (!upgrade || upgrade.endedAt || ++this.#answers >= SETTLED_READS) this.comeBack();
    } catch (error: unknown) {
      if (revision !== this.#revision) return;
      if (!away(error)) {
        // It answers again, and wants another session or a later acceptance: the page shows that.
        if (this.closed()) this.comeBack();
        return;
      }
      this.#answers = 0;
      this.closed.set(true);
    } finally {
      this.#reading = false;
    }
  }

  private comeBack(): void {
    this.document.location.reload();
  }

  /** The guide of the release itself, whose files it is about. */
  protected guide(version: string): string {
    return `https://github.com/shipkeepdev/shipkeep/blob/v${version}/docs/INSTALL.md#upgrade`;
  }
}

/** No answer at all, one of the proxy in front, or the refusal of a control plane on hold. */
function away(error: unknown): boolean {
  return error instanceof IdentityRequestError && [0, 502, 503, 504].includes(error.status);
}
