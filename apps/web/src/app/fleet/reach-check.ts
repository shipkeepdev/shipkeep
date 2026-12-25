import { computed, inject, Injectable, signal } from '@angular/core';

import { FleetApi, type NodeReachability } from './fleet-api';

/** Asks whether visitors reach a server that just joined (#973). Provided by the card that shows it. */
@Injectable()
export class ReachCheck {
  private readonly api = inject(FleetApi);
  private readonly answer = signal<NodeReachability | null | undefined>(undefined);
  /** Undefined while it is asked, null when nobody could tell. */
  readonly reach = this.answer.asReadonly();
  readonly closed = computed(() => this.reach()?.state === 'closed');
  #asked = 0;

  reset(): void {
    this.#asked++;
    this.answer.set(undefined);
  }

  async ask(organizationId: string, nodeId: string): Promise<void> {
    this.reset();
    const asked = this.#asked;
    const reach = await this.api.checkReachability(organizationId, nodeId).catch(() => null);
    if (asked === this.#asked) this.answer.set(reach);
  }
}
