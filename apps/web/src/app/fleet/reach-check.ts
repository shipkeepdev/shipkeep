import { computed, inject, Injectable, signal } from '@angular/core';

import { IdentityRequestError } from '../identity/identity-api';

import { FleetApi, type NodeReachability } from './fleet-api';

/** Asks whether visitors reach a server that just joined (#973). Provided by the card that shows it. */
@Injectable()
export class ReachCheck {
  private readonly api = inject(FleetApi);
  private readonly answer = signal<NodeReachability | null | undefined>(undefined);
  /** Undefined while it is asked, null when nobody could tell. */
  readonly reach = this.answer.asReadonly();
  readonly closed = computed(() => this.reach()?.state === 'closed');
  private readonly removed = signal(false);
  /** It is not in Shipkeep any more. */
  readonly gone = this.removed.asReadonly();
  #asked = 0;

  reset(): void {
    this.#asked++;
    this.answer.set(undefined);
    this.removed.set(false);
  }

  async ask(organizationId: string, nodeId: string): Promise<void> {
    this.reset();
    const asked = this.#asked;
    let gone = false;
    const reach = await this.api
      .checkReachability(organizationId, nodeId)
      .catch((error: unknown) => {
        gone = error instanceof IdentityRequestError && error.status === 404;
        return null;
      });
    if (asked !== this.#asked) return;
    this.removed.set(gone);
    this.answer.set(reach);
  }
}
