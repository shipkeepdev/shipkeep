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

import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { FleetApi, type FleetNode, type NodeReachability } from './fleet-api';

/** What stayed silent from the internet, as a sentence to translate. */
export function closedTitle(ports: readonly number[]): string {
  const [port] = ports;
  if (ports.length !== 1) return 'Nothing answers from the internet on ports 80 and 443';
  return port === 80
    ? 'Nothing answers from the internet on port 80'
    : 'Nothing answers from the internet on port 443';
}

/** The ports of the web that stayed silent on one of a server's addresses, in order. */
export function silentPorts({ addresses }: NodeReachability): number[] {
  return [
    ...(addresses.some(({ http }) => http === 'silent') ? [80] : []),
    ...(addresses.some(({ https }) => https === 'silent') ? [443] : []),
  ];
}

/**
 * Whether a server answers from the internet (#973), asked when the page opens and each time its
 * addresses change: a firewall in front of it drops visitors while everything on it is healthy.
 */
@Component({
  selector: 'sk-server-reach',
  imports: [Icon, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="field-label">{{ 'From the internet' | t }}</div>
    <div class="flex min-w-0 items-start gap-3 max-sm:flex-col">
      <div class="min-w-0 flex-1 text-[13px]" role="status">
        @if (asking()) {
          <span class="text-mute2">{{ 'Checking…' | t }}</span>
        } @else {
          <span class="flex items-start gap-2" [class.text-dim]="!said().tone">
            @if (said().tone === 'closed') {
              <sk-icon name="alert-triangle" class="mt-0.5 shrink-0 text-[15px] text-amber" />
            } @else if (said().tone === 'open') {
              <span class="dot mt-[7px] shrink-0 text-green"></span>
            }
            <span class="min-w-0">{{ said().text | t }}</span>
          </span>
          @if (said().tone === 'closed') {
            <p class="mt-1 text-[12.5px] leading-[1.5] text-mute2">
              {{
                'A firewall is the likely cause, most often the provider’s. Open TCP ports 80 and 443 there, then check again. Until then your applications run, but nobody reaches them.'
                  | t
              }}
            </p>
          }
        }
      </div>
      @if (again()) {
        <button
          type="button"
          class="btn btn-xs shrink-0"
          [attr.aria-disabled]="asking() ? 'true' : null"
          (click)="ask()"
        >
          {{ 'Check again' | t }}
        </button>
      }
    </div>
  `,
  // A row of the card, so that the lines between its rows stay.
  host: { class: 'field-row' },
})
export class ServerReach {
  private readonly api = inject(FleetApi);
  readonly organizationId = input.required<string>();
  readonly node = input.required<FleetNode>();
  protected readonly asking = signal(true);
  /** Null after a request that failed: the server was not asked. */
  private readonly answer = signal<NodeReachability | null>(null);
  /** What the question depends on: the page reads the server again every few seconds. */
  private readonly asked = computed(() =>
    JSON.stringify([this.organizationId(), this.node().id, this.node().publicAddresses]),
  );
  protected readonly said = computed((): { text: string; tone?: 'open' | 'closed' } => {
    const answer = this.answer();
    if (!answer) return { text: 'The check did not finish; try again in a moment' };
    switch (answer.state) {
      case 'closed':
        return { text: closedTitle(silentPorts(answer)), tone: 'closed' };
      case 'reached':
        return answer.addresses.every(
          ({ http, https }) => http !== 'refused' && https !== 'refused',
        )
          ? { text: 'It answers on ports 80 and 443', tone: 'open' }
          : { text: 'It is reached; nothing listens on ports 80 and 443 yet', tone: 'open' };
      case 'not_asked':
        return {
          text:
            answer.reason === 'control_plane'
              ? 'Not checked: the control plane runs on this server'
              : 'Set its public address first',
        };
      default:
        return { text: 'Cannot tell: the control plane could not ask' };
    }
  });
  protected readonly again = computed(() => this.answer()?.state !== 'not_asked');
  #revision = 0;

  constructor() {
    effect(() => {
      this.asked();
      untracked(() => {
        this.answer.set(null);
        this.asking.set(false);
        void this.ask();
      });
    });
  }

  protected async ask(): Promise<void> {
    if (this.asking()) return;
    const revision = ++this.#revision;
    this.asking.set(true);
    const answer = await this.api
      .checkReachability(this.organizationId(), this.node().id)
      .catch(() => null);
    if (revision !== this.#revision) return;
    this.answer.set(answer);
    this.asking.set(false);
  }
}
