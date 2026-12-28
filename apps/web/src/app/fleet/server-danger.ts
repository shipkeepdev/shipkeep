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
import { Router } from '@angular/router';

import { MutationRunner } from '../identity/mutation-runner';
import { T } from '../ui/i18n';

import { type FleetNode, runsControlPlane } from './fleet-api';
import type { ServerOrder } from './server-orders-api';
import { ServerRemoval } from './server-removal';

/** The danger zone of a server: removing it, once its name is typed. */
@Component({
  selector: 'sk-server-danger',
  imports: [ServerRemoval, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3.5' },
  template: `
    @if (runner.problem(); as problem) {
      <div class="alert" role="alert">{{ problem | t }}</div>
    }
    <div
      class="flex items-center justify-between gap-4 rounded-2xl border border-[rgb(255_92_92/35%)] bg-black px-5 py-4 max-sm:flex-wrap"
    >
      <div class="min-w-0 flex-1">
        <div class="text-[13.5px]">{{ 'Remove this server' | t }}</div>
        <div class="mt-[3px] text-[12px] text-mute2">
          {{
            (gone()
              ? 'It was removed already.'
              : kept()
                ? 'It runs the control plane, which its agent upgrades: it can be removed only once its agent no longer answers.'
                : 'Its certificates are revoked and its agent is disconnected.'
            ) | t
          }}
        </div>
      </div>
      <button
        type="button"
        class="btn btn-danger shrink-0"
        [attr.aria-label]="'Remove {name}' | t: { name: node().name }"
        [disabled]="gone() || kept() || !!removing()"
        (click)="ask()"
      >
        {{ 'Remove' | t }}
      </button>
    </div>
    @if (removing(); as server) {
      <sk-server-removal
        [organizationId]="organizationId()"
        [node]="server"
        (removed)="removed($event)"
        (cancelled)="removing.set(null)"
      />
    }
  `,
})
export class ServerDanger {
  private readonly router = inject(Router);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly node = input.required<FleetNode>();
  private readonly nodeId = computed(() => this.node().id);
  /** As it was when it was asked: a refresh of the page never empties the name being typed. */
  protected readonly removing = signal<FleetNode | null>(null);
  /** Its page still opens from an old link, and there is nothing left to remove. */
  protected readonly gone = computed(() => this.node().status === 'removed');
  /** Kept while its agent answers: it upgrades the control plane. */
  protected readonly kept = computed(
    () => runsControlPlane(this.node()) && this.node().status !== 'down',
  );

  constructor() {
    // Another server starts over, without what was said of the one before.
    effect(() => {
      this.nodeId();
      untracked(() => {
        this.removing.set(null);
        this.runner.reset();
      });
    });
  }

  protected ask(): void {
    this.runner.reset();
    this.removing.set(this.node());
  }

  /** What becomes of it at its provider may take a moment or be refused: that is followed. */
  protected async removed(order: ServerOrder | null): Promise<void> {
    const servers = ['/orgs', this.organizationId(), 'servers'];
    await (order
      ? this.router.navigate([...servers, 'new'], { queryParams: { order: order.id } })
      : this.router.navigate(servers));
  }
}
