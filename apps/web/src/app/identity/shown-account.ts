import { Injectable, signal } from '@angular/core';

/** The header in which every API request names the account its page shows (#692). */
export const SHOWN_ACCOUNT_HEADER = 'Shipkeep-Account';

/**
 * The account this page shows (#692). The session cookie belongs to the browser, so every tab
 * shares it: once another tab signs in as someone else, this page would read and act with that
 * account's session under its own name. Every request therefore names the account the page shows,
 * and the API refuses one whose session is another's (409 `session_account_changed`); the page
 * then reloads under the account now signed in. The session store keeps `id`; the API clients
 * read it and report the refusals here.
 */
@Injectable({ providedIn: 'root' })
export class ShownAccount {
  readonly id = signal<string | null>(null);
  /** How many requests were refused because the session now belongs to another account. */
  readonly changed = signal(0);

  /** Notes a refusal for another account among the answers; the answer itself is unchanged. */
  async observe(response: Response): Promise<Response> {
    if (response.status === 409) {
      const problem = (await response
        .clone()
        .json()
        .catch(() => null)) as { code?: unknown } | null;
      if (problem?.code === 'session_account_changed') this.changed.update((count) => count + 1);
    }
    return response;
  }
}
