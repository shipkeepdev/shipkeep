import { DOCUMENT } from '@angular/common';
import { effect, inject, Injectable, signal, untracked } from '@angular/core';

import {
  IdentityApi,
  IdentityRequestError,
  type IdentitySchema,
  type SessionProfile,
} from './identity-api';
import { LegalGate } from './legal-gate';
import { ShownAccount } from './shown-account';

@Injectable({ providedIn: 'root' })
export class SessionStore {
  private readonly api = inject(IdentityApi);
  private readonly shown = inject(ShownAccount);
  private readonly legal = inject(LegalGate);
  private readonly document = inject(DOCUMENT);
  private readonly current = signal<SessionProfile | null>(null);
  private readonly status = signal<'loading' | 'anonymous' | 'authenticated' | 'unavailable'>(
    'loading',
  );
  private revision = 0;
  private rechecking = false;
  /** Refusals that asked for a check while one ran. */
  private recheckRequests = 0;
  readonly profile = this.current.asReadonly();
  readonly state = this.status.asReadonly();

  constructor() {
    // Every request names the account this page shows (#692)...
    effect(() => {
      const account = this.current()?.userId ?? null;
      untracked(() => {
        this.shown.id.set(account);
      });
    });
    // ...and once the API answers that the session is now another account's, signed in from
    // another tab, the page reloads under that account: nothing read with its session is shown
    // under this one's name, and nothing more is sent.
    effect(() => {
      if (this.shown.changed() > 0)
        untracked(() => {
          this.document.location.reload();
        });
    });
    // A request refused for want of a session while this page counts itself signed in: the session
    // may have expired. Asking settles it without a loading state: still valid (a wrong password in
    // a form) changes nothing; gone signs the page out, and the app opens the sign-in screen.
    effect(() => {
      if (this.shown.refused() > 0)
        untracked(() => {
          if (this.status() === 'authenticated') void this.recheck();
        });
    });
  }

  /**
   * One check at a time. A refusal that arrives while one runs asks for one more, which runs once it
   * settles: a check of an earlier session (a sign-in happened meanwhile) says nothing of the
   * current one, whose refusal must still be checked.
   */
  private async recheck(): Promise<void> {
    if (this.rechecking) {
      this.recheckRequests += 1;
      return;
    }
    this.rechecking = true;
    try {
      let seen: number;
      do {
        seen = this.recheckRequests;
        const revision = this.revision;
        try {
          await this.api.session();
        } catch (error: unknown) {
          if (
            revision === this.revision &&
            error instanceof IdentityRequestError &&
            error.status === 401
          ) {
            this.clear();
            return;
          }
        }
      } while (this.recheckRequests !== seen && this.status() === 'authenticated');
    } finally {
      this.rechecking = false;
    }
  }

  async refresh(): Promise<void> {
    const revision = ++this.revision;
    this.status.set('loading');
    try {
      const profile = await this.api.session();
      if (revision !== this.revision) return;
      this.accept(profile);
      // What the account must accept before anything else: the page shows it instead (#711).
      this.legal.set(profile.pendingDocuments);
    } catch (error: unknown) {
      if (revision !== this.revision) return;
      this.current.set(null);
      this.status.set(
        error instanceof IdentityRequestError && error.status === 401 ? 'anonymous' : 'unavailable',
      );
    }
  }
  /**
   * A successful login always updates the session, even if its form was left meanwhile: the server
   * has already set the session cookie, so the UI must not keep claiming the user is signed out.
   * Callers use their own `isCurrent` check only for form side effects such as navigation.
   */
  async login(body: IdentitySchema<'LoginCredentialsDto'>, key: string): Promise<void> {
    const revision = ++this.revision;
    let profile: SessionProfile;
    try {
      profile = await this.api.login(body, key);
    } catch (error: unknown) {
      // This login superseded a pending session check; settle the state instead of leaving it
      // stuck on "loading".
      if (revision === this.revision && this.status() === 'loading') void this.refresh();
      throw error;
    }
    if (revision !== this.revision) return;
    this.accept(profile);
    // Whatever another account had to accept is not this one's: its first request says (#711).
    this.legal.clear();
  }
  /** Keeps an account whose deletion was asked; like a login, it signs the account in. */
  async keep(body: IdentitySchema<'LoginCredentialsDto'>, key: string): Promise<void> {
    const revision = ++this.revision;
    let profile: SessionProfile;
    try {
      profile = await this.api.keepAccount(body, key);
    } catch (error: unknown) {
      if (revision === this.revision && this.status() === 'loading') void this.refresh();
      throw error;
    }
    if (revision === this.revision) this.accept(profile);
  }
  async logout(key: string): Promise<void> {
    const revision = ++this.revision;
    try {
      await this.api.logout(key);
      if (revision === this.revision) this.clear();
    } catch (error: unknown) {
      // 401: the session already expired or was revoked elsewhere, so the user is signed out.
      if (error instanceof IdentityRequestError && error.status === 401) {
        if (revision === this.revision) this.clear();
        return;
      }
      if (revision === this.revision)
        this.status.set(this.current() ? 'authenticated' : 'unavailable');
      throw error;
    }
  }
  /**
   * Sets or removes (null) the account's name (#251). The answer is applied only if no login,
   * logout or other session change happened meanwhile: a logout always wins.
   */
  async setDisplayName(name: string | null): Promise<void> {
    const revision = this.revision;
    const profile = await this.api.setDisplayName(name);
    // Only the name changes, and the revision does not move: a logout started meanwhile has
    // already moved it, so this answer is dropped, and one started later still clears the session.
    if (revision !== this.revision) return;
    this.current.update((current) =>
      current?.userId === profile.userId
        ? { ...current, displayName: profile.displayName }
        : current,
    );
  }
  /** Security responses may also contain private grants. Retain only these public fields. */
  accept(profile: SessionProfile): void {
    ++this.revision;
    this.current.set({
      userId: profile.userId,
      email: profile.email,
      displayName: profile.displayName,
      expiresAt: profile.expiresAt,
    });
    this.status.set('authenticated');
  }
  clear(): void {
    ++this.revision;
    this.current.set(null);
    this.status.set('anonymous');
    this.legal.clear();
  }
}
