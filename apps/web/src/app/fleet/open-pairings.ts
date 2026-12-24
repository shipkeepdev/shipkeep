import { Injectable } from '@angular/core';

import type { PairingInstall } from './install-command';

interface OpenPairing {
  readonly id: string;
  readonly install: PairingInstall;
}

/**
 * The commands this tab made, by organization: the API answers a command once, and leaving the page
 * or closing its card must not lose it. In memory only, and nothing in them is a secret.
 */
@Injectable({ providedIn: 'root' })
export class OpenPairings {
  readonly #kept = new Map<string, OpenPairing>();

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
