import { Injectable, signal } from '@angular/core';

import type { PairingInstall } from './install-command';

interface OpenPairing {
  readonly id: string;
  readonly install: PairingInstall;
}
/** Where the command runs: on a server that exists, or as the first-boot script of a new one. */
export type Place = 'here' | 'first-boot';

/**
 * The commands this tab made, by organization: the API answers a command once, and leaving the page
 * or closing its card must not lose it. In memory only, and nothing in them is a secret.
 */
@Injectable({ providedIn: 'root' })
export class OpenPairings {
  readonly #kept = new Map<string, OpenPairing>();
  /** What was chosen last, which also says where the code is to be read. */
  readonly place = signal<Place>('here');

  keep(organizationId: string, pairing: OpenPairing): void {
    this.#kept.set(organizationId, pairing);
  }
  last(organizationId: string): string | null {
    return this.#kept.get(organizationId)?.id ?? null;
  }
  install(organizationId: string, id: string): PairingInstall | null {
    const kept = this.#kept.get(organizationId);
    return kept?.id === id ? kept.install : null;
  }
  forget(organizationId: string): void {
    this.#kept.delete(organizationId);
  }
}
