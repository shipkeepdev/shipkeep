import { computed, effect, inject, Injectable, signal, untracked } from '@angular/core';

import { SessionStore } from '../identity/session-store';

import { type BackupTargetCreated } from './backup-targets-api';

interface Waiting {
  /** Who asked for it: nobody else ever reads it. */
  readonly account: string | undefined;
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
  /** The last account known: it stays the one on screen while its session cannot be read. */
  private readonly last = signal<string | undefined>(undefined);
  private readonly account = computed(() => this.session.profile()?.userId ?? this.last());

  constructor() {
    effect(() => {
      const account = this.session.profile()?.userId;
      const left = this.session.state() === 'anonymous';
      untracked(() => {
        // Not while the session cannot be read: the same person is most likely still there.
        const last = this.last();
        if (left || (account && last && account !== last)) this.waiting.set([]);
        if (account) this.last.set(account);
      });
    });
  }

  /** Those of an organization, the first one given first. */
  of(organizationId: string): readonly BackupTargetCreated[] {
    return this.waiting()
      .filter((key) => key.organizationId === organizationId && key.account === this.account())
      .map(({ created }) => created);
  }
  /**
   * What keeps the key of a storage that is asked for now, whenever it comes: for the account on
   * screen as it is asked, and not at all once that one has left (#863).
   */
  receiver(organizationId: string): (created: BackupTargetCreated) => void {
    const account = this.account();
    return (created) => {
      if (this.session.state() === 'anonymous' || this.account() !== account) return;
      this.waiting.update((keys) => [...keys, { account, organizationId, created }]);
    };
  }
  /** The person saved it, or its storage was deleted: nothing needs it any more. */
  forget(targetId: string): void {
    this.waiting.update((keys) => keys.filter(({ created }) => created.target.id !== targetId));
  }
}
