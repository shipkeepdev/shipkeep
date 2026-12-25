import { Injectable, signal } from '@angular/core';

import type { PairingInstall } from './install-command';
import type { Purchase, ServerHost } from './server-shops';

interface OpenPairing {
  readonly id: string;
  readonly install: PairingInstall;
}
/**
 * How a server is added: with a command on one that exists, created at a provider that Shipkeep
 * knows (ADR 0044), or with a first-boot script at another one.
 */
export type Place = 'here' | ServerHost | 'first-boot';

/** What was chosen for a server that could not be ordered, or before its provider was connected. */
export interface WantedServer {
  /** Empty when none was given yet. */
  readonly name: string;
  readonly place: string;
  /** Null to choose another model. */
  readonly type: string | null;
}

/**
 * The commands this tab made, by organization: the API answers a command once, and leaving the page
 * or closing its card must not lose it. In memory only, and nothing in them is a secret.
 */
@Injectable({ providedIn: 'root' })
export class OpenPairings {
  readonly #kept = new Map<string, OpenPairing>();
  /** What was chosen last, which also says where the code is to be read. */
  readonly place = signal<Place>('here');
  /** What an order that failed begins again from. */
  readonly wanted = signal<WantedServer | null>(null);
  /** The server bought on the site of a provider: it is the command's turn. */
  readonly bought = signal<Purchase | null>(null);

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
