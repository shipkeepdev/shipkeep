import { effect, inject, Injectable, signal, untracked } from '@angular/core';

import { SessionStore } from '../identity/session-store';

import { type BackupTargetCreated } from './backup-targets-api';

interface Waiting {
  readonly organizationId: string;
  readonly created: BackupTargetCreated;
}

/**
 * The recovery keys that nobody said are saved yet (ADR 0038, section 6). The server gives each one
 * once: another section, another page or another organization must not lose it, also when it arrives
 * only after the person left. In memory alone, and only for the account it was given to.
 */
@Injectable({ providedIn: 'root' })
export class RecoveryKeys {
  private readonly session = inject(SessionStore);
  private readonly waiting = signal<readonly Waiting[]>([]);
  #account: string | undefined;

  constructor() {
    effect(() => {
      const account = this.session.profile()?.userId;
      const left = this.session.state() === 'anonymous';
      untracked(() => {
        // Not while the session cannot be read: the same person is most likely still there.
        if (left || (account && this.#account && account !== this.#account)) this.waiting.set([]);
        if (account) this.#account = account;
      });
    });
  }

  /** Those of an organization, the first one given first. */
  of(organizationId: string): readonly BackupTargetCreated[] {
    return this.waiting()
      .filter((key) => key.organizationId === organizationId)
      .map(({ created }) => created);
  }
  keep(organizationId: string, created: BackupTargetCreated): void {
    this.waiting.update((keys) => [...keys, { organizationId, created }]);
  }
  /** The person saved it, or its storage was deleted: nothing needs it any more. */
  forget(targetId: string): void {
    this.waiting.update((keys) => keys.filter(({ created }) => created.target.id !== targetId));
  }
}
