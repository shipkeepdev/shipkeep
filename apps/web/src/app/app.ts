import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  PendingTasks,
  untracked,
} from '@angular/core';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';

import { LegalAcceptance } from './identity/legal-acceptance';
import { LegalGate } from './identity/legal-gate';
import { SessionStore } from './identity/session-store';
import { NoticeHost } from './ui/notice';

/** Pages a signed-out visitor may be on: the welcome page and the screens of signing in. */
const PUBLIC_PATHS = ['/', '/home', '/auth', '/verify-email', '/reset-password'];

@Component({
  imports: [LegalAcceptance, RouterOutlet, NoticeHost],
  selector: 'sk-root',
  templateUrl: './app.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  private readonly session = inject(SessionStore);
  private readonly legal = inject(LegalGate);
  /**
   * The account has the current terms to accept (ADR 0037, section 9): the acceptance screen
   * takes the place of the page, which comes back, as it was, once they are accepted.
   */
  protected readonly accepting = computed(
    () => this.session.state() === 'authenticated' && this.legal.pending().length > 0,
  );

  private readonly router = inject(Router);

  constructor() {
    inject(PendingTasks).run(() => this.session.refresh());
    // Signed out on a page that needs an account, at the first load or once a session expired: the
    // sign-in screen, rather than a page of refusals that each count against this network.
    effect(() => {
      if (this.session.state() === 'anonymous')
        untracked(() => {
          this.toSignIn();
        });
    });
    const navigations = this.router.events.subscribe((event) => {
      if (event instanceof NavigationEnd && this.session.state() === 'anonymous') this.toSignIn();
    });
    inject(DestroyRef).onDestroy(() => {
      navigations.unsubscribe();
    });
  }

  private toSignIn(): void {
    const path = this.router.url.split(/[?#]/, 1)[0] ?? '';
    if (PUBLIC_PATHS.some((open) => path === open || path.startsWith(`${open}/`))) return;
    void this.router.navigateByUrl('/auth/login');
  }
}
