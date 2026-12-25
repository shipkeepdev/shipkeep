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
import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { FleetApi, type Pairing } from './fleet-api';
import type { WantedServer } from './open-pairings';
import { ReachCheck } from './reach-check';
import { Said } from './said';
import { orderView, type OrderStage } from './server-order-view';
import { HETZNER_CONSOLE, type ServerOrder, ServerOrdersApi } from './server-orders-api';
import { ServerReady } from './server-ready';
import { ServerSteps } from './server-steps';

const POLL_MS = 2500;
/** Nothing changes by itself any more. */
const SETTLED: ReadonlySet<OrderStage> = new Set(['refused', 'lost', 'late', 'joined']);

/**
 * Follows a server that was ordered, from the answer of its provider to its agent (ADR 0044). It
 * presents itself to the pairing of its order, which recognizes its address: nobody types a code.
 */
@Component({
  selector: 'sk-ordered-server',
  imports: [Icon, Said, ServerReady, ServerSteps, T],
  providers: [ReachCheck],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card flex min-w-0 flex-col" aria-labelledby="ordered-title">
      <div
        class="flex items-center justify-between gap-5 border-b border-line2 px-5 py-4 max-sm:px-4"
      >
        <h2 id="ordered-title" #title tabindex="-1" class="text-[15px] font-medium outline-none">
          {{ view()?.title ?? { t: 'Add a server' } | said }}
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
      <div class="flex max-w-[640px] flex-col gap-4 p-5 max-sm:p-4">
        @if (view(); as shown) {
          <sk-server-steps [rows]="shown.rows" />
          @switch (shown.stage) {
            @case ('refused') {
              <div class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch">
                @if (shown.soldOut) {
                  <button type="button" class="btn btn-primary" (click)="again(false)">
                    {{ 'Choose another model' | t }}
                  </button>
                }
                <button
                  type="button"
                  class="btn"
                  [class.btn-primary]="!shown.soldOut"
                  (click)="again(true)"
                >
                  {{ 'Try again' | t }}
                </button>
                @if (!shown.soldOut) {
                  <a class="btn" [href]="console" target="_blank" rel="noopener noreferrer">{{
                    'Open the Hetzner console' | t
                  }}</a>
                }
              </div>
            }
            @case ('stopped')
            @case ('late') {
              <div class="flex flex-wrap items-center gap-2.5 max-sm:flex-col max-sm:items-stretch">
                <button type="button" class="btn btn-primary" (click)="byHand.emit()">
                  {{ 'Connect it by hand' | t }}
                </button>
              </div>
            }
            @case ('joined') {
              <sk-server-ready
                [organizationId]="organizationId()"
                (recheck)="ask(shown.nodeId)"
                (another)="again(null)"
              />
            }
            @case ('lost') {}
            @default {
              @if (shown.stranger) {
                <button
                  type="button"
                  class="btn btn-primary self-start max-sm:self-stretch"
                  (click)="code.emit(order()!.pairingId!)"
                >
                  {{ 'Type its code' | t }}
                </button>
              }
              <p class="m-0 text-[12.5px] leading-[1.55] text-mute">
                {{ 'You can close this page: the installation continues on the server.' | t }}
              </p>
            }
          }
        } @else {
          <p class="m-0 text-[13px] text-mute" role="status">{{ 'Loading…' | t }}</p>
        }
        @if (unread()) {
          <p class="m-0 text-[12.5px] text-mute" role="status">
            {{ 'The control plane does not answer. This page keeps asking.' | t }}
          </p>
        }
      </div>
    </section>
  `,
})
export class OrderedServer {
  private readonly api = inject(ServerOrdersApi);
  private readonly fleet = inject(FleetApi);
  private readonly i18n = inject(I18n);
  private readonly check = inject(ReachCheck);
  private readonly titleElement = viewChild.required<ElementRef<HTMLElement>>('title');
  readonly organizationId = input.required<string>();
  /** From the address of the page. */
  readonly orderId = input.required<string>();
  readonly closed = output();
  readonly joined = output();
  /** To order again: from what was chosen, or from nothing. */
  readonly retried = output<WantedServer | null>();
  readonly byHand = output();
  /** The pairing to type a code for. */
  readonly code = output<string>();

  protected readonly console = HETZNER_CONSOLE;
  protected readonly order = signal<ServerOrder | null>(null);
  private readonly pairing = signal<Pairing | null | undefined>(undefined);
  protected readonly unread = signal(false);
  protected readonly view = computed(() => {
    const order = this.order();
    if (!order) return null;
    // Created, and nothing read of its pairing yet: a moment without a word, not a wrong one.
    if (order.state === 'created' && !order.nodeId && this.pairing() === undefined) return null;
    return orderView(this.i18n, {
      order,
      pairing: this.pairing(),
      reach: this.check.reach(),
      place: this.i18n.t(order.city),
    });
  });
  private readonly nodeId = computed(() => this.view()?.nodeId ?? null);
  private readonly settled = computed(() => {
    const stage = this.view()?.stage;
    return !!stage && SETTLED.has(stage);
  });
  #revision = 0;
  #failures = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      this.orderId();
      untracked(() => {
        ++this.#revision;
        this.order.set(null);
        this.pairing.set(undefined);
        this.check.reset();
        void this.read();
      });
    });
    effect((onCleanup) => {
      if (this.settled()) return;
      const timer = setInterval(() => void this.read(), POLL_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
    effect(() => {
      const nodeId = this.nodeId();
      if (!nodeId) return;
      untracked(() => {
        this.joined.emit();
        void this.ask(nodeId);
      });
    });
    // Whoever ordered it starts reading at its title.
    effect(() => {
      this.titleElement().nativeElement.focus({ preventScroll: true });
    });
  }

  private async read(): Promise<void> {
    const revision = this.#revision;
    const organizationId = this.organizationId();
    try {
      let order = this.order();
      if (!order || order.state === 'sending') {
        const orders = await this.api.orders(organizationId);
        order = orders.find(({ id }) => id === this.orderId()) ?? null;
        if (revision !== this.#revision) return;
        // One of long ago, or of another organization: there is nothing to follow.
        if (!order) {
          this.closed.emit();
          return;
        }
      }
      const pairing =
        order.state === 'created' && !order.nodeId
          ? await this.readPairing(organizationId, order.pairingId)
          : undefined;
      if (revision !== this.#revision) return;
      this.#failures = 0;
      this.unread.set(false);
      this.pairing.set(pairing);
      this.order.set(order);
    } catch {
      if (revision === this.#revision && ++this.#failures > 1) this.unread.set(true);
    }
  }

  /** Null when there is none any more: a pairing is deleted some time after its hour. */
  private async readPairing(organizationId: string, id: string | null): Promise<Pairing | null> {
    if (!id) return null;
    return this.fleet.pairing(organizationId, id).catch((error: unknown) => {
      if (error instanceof IdentityRequestError && error.status === 404) return null;
      throw error;
    });
  }

  protected async ask(nodeId: string | null): Promise<void> {
    if (nodeId) await this.check.ask(this.organizationId(), nodeId);
  }

  /** `same` keeps the model, false only the place and the name, null nothing. */
  protected again(same: boolean | null): void {
    const order = this.order();
    this.retried.emit(
      order && same !== null
        ? { name: order.name, place: order.place, type: same ? order.type : null }
        : null,
    );
  }
}
