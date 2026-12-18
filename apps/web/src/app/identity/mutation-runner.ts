import { DestroyRef, inject, Injectable, signal } from '@angular/core';

import {
  EMAIL_NOT_CONFIGURED,
  IdentityRequestError,
  newMutationKey,
  ORGANIZATION_SUSPENDED,
  QUOTA_EXCEEDED,
} from './identity-api';

class ExpiredAttemptError extends Error {
  constructor() {
    super('The previous result is uncertain. Start again before submitting a new request.');
  }
}

/** Component lifetime only. Native private fields keep credentials out of object serialization. */
export class MutationAttempt {
  #body: string | undefined;
  #key: string | undefined;
  #started = 0;

  keyFor(body: unknown, now = Date.now()): string {
    const serialized = JSON.stringify(body);
    if (this.#key && this.#body === serialized) {
      // The server's cache lasts five minutes. Leave one minute for transport and clock variation.
      if (now < this.#started || now - this.#started >= 240000) throw new ExpiredAttemptError();
      return this.#key;
    }
    this.#body = serialized;
    this.#started = now;
    this.#key = newMutationKey();
    return this.#key;
  }

  reset(): void {
    this.#body = undefined;
    this.#key = undefined;
    this.#started = 0;
  }
}

type Outcome<T> = { ok: true; value: T } | { ok: false };

/** Provide on a form, never at root: retries and private snapshots end with that form. */
@Injectable()
export class MutationRunner {
  #attempt = new MutationAttempt();
  #revision = 0;
  #destroyed = false;
  #timer: ReturnType<typeof setInterval> | undefined;
  private readonly pending = signal(false);
  private readonly failure = signal<string | null>(null);
  private readonly remaining = signal(0);
  private readonly restart = signal(false);
  private readonly lastStatus = signal<number | null>(null);
  private readonly lastCode = signal<string | null>(null);
  /** HTTP status of the last refusal, or null. */
  readonly status = this.lastStatus.asReadonly();
  /** The problem code of the last refusal (`legal_version_changed`…), or null. */
  readonly problemCode = this.lastCode.asReadonly();
  readonly busy = this.pending.asReadonly();
  readonly problem = this.failure.asReadonly();
  readonly cooldown = this.remaining.asReadonly();
  readonly restartRequired = this.restart.asReadonly();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.#destroyed = true;
      this.reset();
      clearInterval(this.#timer);
    });
  }

  async run<T>(
    body: unknown,
    operation: (key: string, isCurrent: () => boolean) => Promise<T>,
  ): Promise<Outcome<T>> {
    if (this.#destroyed || this.busy() || this.cooldown() || this.restartRequired())
      return { ok: false };
    const revision = ++this.#revision;
    this.pending.set(true);
    this.failure.set(null);
    this.lastStatus.set(null);
    this.lastCode.set(null);
    try {
      const value = await operation(this.#attempt.keyFor(body), () => revision === this.#revision);
      if (revision !== this.#revision) return { ok: false };
      this.#attempt.reset();
      return { ok: true, value };
    } catch (error: unknown) {
      if (revision !== this.#revision) return { ok: false };
      if (error instanceof ExpiredAttemptError) {
        this.failure.set(error.message);
        this.restart.set(true);
      } else if (error instanceof IdentityRequestError) {
        this.lastStatus.set(error.status);
        this.lastCode.set(error.problem?.code ?? null);
        this.failure.set(error.message);
        // An installation without email refuses before anything happens, and so does a quota
        // (ADR 0037): starting again cannot change either, and that outcome is certain.
        const certain =
          error.problem?.code === EMAIL_NOT_CONFIGURED || error.problem?.code === QUOTA_EXCEEDED;
        // A conflict is settled by starting again, except those no retry can change, and a
        // suspension, which no fresh start ends either.
        this.restart.set(
          error.status === 409 && !certain && error.problem?.code !== ORGANIZATION_SUSPENDED,
        );
        // A timeout may follow a commit, and a later retry can be throttled before replay lookup.
        // Keep the original key through 429 too, or the next retry could duplicate that commit.
        // A suspended organization's refusal also comes before the stored result is looked up,
        // like a rate limit: an earlier uncertain attempt may still have committed, and only its
        // key replays it once the suspension ends (ADR 0037), so that key is kept.
        if (
          certain ||
          (error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status))
        )
          this.#attempt.reset();
        this.wait(error.retryAfterSeconds);
      } else {
        this.failure.set('This request could not be completed. Try again shortly.');
      }
      return { ok: false };
    } finally {
      if (revision === this.#revision) this.pending.set(false);
    }
  }

  reset(): void {
    ++this.#revision;
    this.#attempt.reset();
    this.pending.set(false);
    this.failure.set(null);
    this.lastStatus.set(null);
    this.lastCode.set(null);
    this.restart.set(false);
    // Starting over never bypasses an outstanding server-requested wait.
  }

  private wait(seconds: number): void {
    const duration = Number.isFinite(seconds) ? Math.max(0, Math.min(3600, Math.ceil(seconds))) : 0;
    if (!duration) return;
    clearInterval(this.#timer);
    this.remaining.set(duration);
    const until = Date.now() + duration * 1000;
    this.#timer = setInterval(() => {
      this.remaining.set(Math.max(0, Math.min(duration, Math.ceil((until - Date.now()) / 1000))));
      if (!this.remaining()) clearInterval(this.#timer);
    }, 1000);
  }
}
