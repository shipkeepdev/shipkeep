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

import { GREEN } from '../dashboard/format';
import { closedTitle } from '../fleet/server-reach';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';
import { PulseTrace, type Traced } from '../ui/pulse';

import { DeliveryApi, type DomainReach, type EnvironmentRef } from './delivery-api';

/**
 * Says when nobody reaches an application that runs (#973): its deployment succeeded, since the
 * health check is made on the server, and a firewall in front of that server drops its visitors.
 * Nothing shows while the address answers, or when nothing could be learned.
 */
@Component({
  selector: 'sk-application-reach',
  imports: [Icon, T, PulseTrace],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (closed(); as ports) {
      <div class="note note-warn flex-wrap items-center" role="status">
        <sk-icon name="alert-triangle" class="text-amber" />
        <div class="min-w-[200px] flex-1">
          <span class="text-fg">{{ title() | t }}</span>
          <p class="mt-0.5">
            {{
              'A firewall is the likely cause, most often the provider’s. Open TCP ports 80 and 443 there, then check again. Until then the application runs, but nobody reaches it.'
                | t
            }}
          </p>
        </div>
        <button
          type="button"
          class="btn btn-xs"
          [attr.aria-disabled]="asking() ? 'true' : null"
          (click)="ask(true)"
        >
          {{ (asking() ? 'Checking…' : 'Check again') | t }}
        </button>
      </div>
    } @else if (opened()) {
      <div class="note items-center" role="status">
        <sk-pulse [status]="answers" />
        <span class="min-w-0 flex-1">{{
          'It answers from the internet now: visitors reach the application.' | t
        }}</span>
      </div>
    }
  `,
})
export class ApplicationReach {
  protected readonly answers: Traced = { color: GREEN, pulse: 'beats' };
  private readonly api = inject(DeliveryApi);
  readonly environment = input.required<EnvironmentRef>();
  readonly applicationId = input.required<string>();
  /** What the question depends on, such as the release that serves; null while there is none. */
  readonly question = input.required<string | null>();
  readonly answered = output<readonly DomainReach[]>();
  protected readonly asking = signal(false);
  protected readonly opened = signal(false);
  private readonly answer = signal<readonly DomainReach[]>([]);
  protected readonly closed = computed(() => {
    const ports = this.answer()
      .filter(({ state }) => state === 'closed')
      .flatMap(({ closedPorts }) => closedPorts);
    return ports.length ? [...new Set(ports)] : null;
  });
  protected readonly title = computed(() => closedTitle(this.closed() ?? []));
  #revision = 0;

  constructor() {
    effect(() => {
      this.applicationId();
      const question = this.question();
      untracked(() => {
        this.#revision++;
        this.asking.set(false);
        this.opened.set(false);
        this.show([]);
        if (question !== null) void this.ask();
      });
    });
  }

  protected async ask(byHand = false): Promise<void> {
    if (this.asking()) return;
    const revision = ++this.#revision;
    this.asking.set(true);
    // A check that fails changes nothing: what the last one saw still stands.
    const answer = await this.api
      .checkReachability(this.environment(), this.applicationId())
      .catch(() => null);
    if (revision !== this.#revision) return;
    this.asking.set(false);
    if (!answer) return;
    this.show(answer);
    this.opened.set(byHand && !this.closed() && answer.some(({ state }) => state === 'answers'));
  }

  private show(answer: readonly DomainReach[]): void {
    this.answer.set(answer);
    this.answered.emit(answer);
  }
}
