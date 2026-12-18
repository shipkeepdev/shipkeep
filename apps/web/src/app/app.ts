import { ChangeDetectionStrategy, Component, computed, inject, PendingTasks } from '@angular/core';
import { RouterOutlet } from '@angular/router';

import { LegalAcceptance } from './identity/legal-acceptance';
import { LegalGate } from './identity/legal-gate';
import { SessionStore } from './identity/session-store';
import { NoticeHost } from './ui/notice';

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

  constructor() {
    inject(PendingTasks).run(() => this.session.refresh());
  }
}
