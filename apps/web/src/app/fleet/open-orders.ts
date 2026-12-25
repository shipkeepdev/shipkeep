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

import { I18n, T } from '../ui/i18n';

import type { FleetNode } from './fleet-api';
import { openOrder } from './server-order-view';
import { billed, type ServerOrder, ServerOrdersApi } from './server-orders-api';

/**
 * The servers ordered at Hetzner that the list of servers does not show, since they cost: those that
 * never connected, and those whose deletion did not end. Hidden while there is none.
 */
@Component({
  selector: 'sk-open-orders',
  imports: [T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'empty:hidden' },
  template: `
    @if (rows().length) {
      <section class="card flex min-w-0 flex-col gap-1 p-5" aria-labelledby="open-orders-title">
        <h2 id="open-orders-title" class="text-[14px] font-medium">
          {{ 'Ordered at Hetzner, not in the list' | t }}
        </h2>
        <ul class="m-0 flex list-none flex-col p-0">
          @for (row of rows(); track row.id) {
            <li
              class="flex items-center justify-between gap-4 border-b border-line2 py-3 last:border-b-0 last:pb-0"
            >
              <div class="min-w-0">
                <span class="block truncate font-mono text-[12.5px]">{{ row.name }}</span>
                <span class="mt-0.5 block text-[12px] text-mute"
                  >{{ row.state | t }}
                  @if (row.price) {
                    · {{ '{price} a month' | t: { price: row.price } }}
                  }
                </span>
              </div>
              <button
                type="button"
                class="btn btn-sm shrink-0"
                [attr.aria-label]="'Follow {name}' | t: { name: row.name }"
                (click)="followed.emit(row.id)"
              >
                {{ 'Follow' | t }}
              </button>
            </li>
          }
        </ul>
      </section>
    }
  `,
})
export class OpenOrders {
  private readonly api = inject(ServerOrdersApi);
  private readonly i18n = inject(I18n);
  readonly organizationId = input.required<string>();
  /** The servers in the list, or null until they are read. Read again, the orders are too. */
  readonly nodes = input.required<readonly FleetNode[] | null>();
  /** The one that the page follows already. */
  readonly shown = input<string>();
  readonly followed = output<string>();

  private readonly orders = signal<readonly ServerOrder[]>([]);
  protected readonly rows = computed(() => {
    const nodes = this.nodes();
    if (!nodes) return [];
    return this.orders().flatMap((order) => {
      const state = order.id === this.shown() ? null : openOrder(order, nodes, Date.now());
      if (!state) return [];
      const price = billed(order) ? this.i18n.money(order.monthly.net, order.currency) : null;
      return [{ id: order.id, name: order.name, state, price }];
    });
  });
  #loads = 0;

  constructor() {
    effect(() => {
      const organizationId = this.organizationId();
      const read = this.nodes() !== null;
      this.shown();
      if (!read) return;
      untracked(() => void this.load(organizationId));
    });
  }

  private async load(organizationId: string): Promise<void> {
    const load = ++this.#loads;
    // A role that may not read them, or a read that failed: the list of servers stands without it.
    const orders = await this.api.orders(organizationId).catch(() => []);
    if (load === this.#loads) this.orders.set(orders);
  }
}
