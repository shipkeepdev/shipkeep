import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { MutationRunner } from '../identity/mutation-runner';
import { I18n, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { Said } from './said';
import { refusedText } from './server-order-view';
import { type ServerOrder, ServerOrdersApi } from './server-orders-api';
import type { Text } from './server-view';

/**
 * Asks for the name of a server that was ordered, then deletes it at its provider with its disk
 * (ADR 0044, rule 7). It is not in Shipkeep any more, or never was.
 */
@Component({
  selector: 'sk-server-deletion',
  imports: [ConfirmByName, Said, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <sk-confirm-by-name
      [heading]="i18n.t('Delete {name} at Hetzner', { name: order().name })"
      [resourceName]="order().name"
      [fieldLabel]="i18n.t('Server name')"
      [actionLabel]="i18n.t('Delete the server')"
      [busyLabel]="i18n.t('Deleting…')"
      [keepLabel]="i18n.t('Keep it')"
      [typeLabel]="i18n.t('This cannot be undone. Type its name to confirm:')"
      [busy]="runner.busy()"
      [blocked]="!!runner.cooldown()"
      (confirmed)="remove()"
      (cancelled)="cancelled.emit()"
    >
      <p>{{ terms() | said }}</p>
    </sk-confirm-by-name>
    @if (refused(); as text) {
      <div class="alert mt-3" role="alert">{{ text | said }}</div>
    } @else if (runner.problem(); as text) {
      <div class="alert mt-3" role="alert">{{ text | t }}</div>
    }
  `,
  host: { class: 'block' },
})
export class ServerDeletion {
  private readonly api = inject(ServerOrdersApi);
  protected readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly order = input.required<ServerOrder>();
  /** The order, with what became of its deletion so far. */
  readonly asked = output<ServerOrder>();
  readonly cancelled = output();
  protected readonly refused = signal<Text | null>(null);
  protected readonly terms = computed((): Text => {
    const { monthly, currency } = this.order();
    return {
      t: 'Its disk is erased with everything on it, and Hetzner stops billing {price} a month.',
      values: { price: this.i18n.money(monthly.net, currency) },
    };
  });

  protected async remove(): Promise<void> {
    const order = this.order();
    this.refused.set(null);
    const outcome = await this.runner.run({ delete: order.id }, () =>
      this.api.deleteServer(this.organizationId(), order),
    );
    if (outcome.ok) {
      this.asked.emit(outcome.value);
      return;
    }
    const code = this.runner.problemCode();
    // Somebody else asked first: what became of it is the answer.
    if (code === 'provider_server_deleting' || code === 'provider_server_deleted') {
      this.asked.emit({ ...order, deletion: 'sending' });
      return;
    }
    const refused = refusedText(code, { name: order.name });
    if (!refused) return;
    this.runner.reset();
    this.refused.set(refused);
  }
}
