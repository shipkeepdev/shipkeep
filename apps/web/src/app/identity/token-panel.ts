import { FocusMonitor } from '@angular/cdk/a11y';
import { TitleCasePipe } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  type ElementRef,
  inject,
  Injector,
  PendingTasks,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';

import { TokenScopePicker } from '../access/token-scope-picker';
import { I18n, LocalDate, T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';
import { SELECT_PARTS } from '../ui/select';

import { PrivateClipboard } from './private-clipboard';
import { SessionStore } from './session-store';
import { TOKEN_LIFETIMES, TokenFormStore } from './token-form-store';

@Component({
  selector: 'sk-token-panel',
  imports: [
    Reveal,
    LocalDate,
    TitleCasePipe,
    ReactiveFormsModule,
    TokenScopePicker,
    T,
    ...SELECT_PARTS,
  ],
  providers: [TokenFormStore, PrivateClipboard],
  templateUrl: './token-panel.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TokenPanel {
  protected readonly store = inject(TokenFormStore);
  protected readonly clipboard = inject(PrivateClipboard);
  protected readonly lifetimes = TOKEN_LIFETIMES;
  protected readonly working = signal(false);
  protected readonly tableOverflows = signal(false);
  private readonly i18n = inject(I18n);
  private readonly session = inject(SessionStore);
  private readonly focus = inject(FocusMonitor);
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly pendingTasks = inject(PendingTasks);
  private readonly route = inject(ActivatedRoute, { optional: true });
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly firstField = viewChild<ElementRef<HTMLInputElement>>('firstField');
  private readonly feedback = viewChild<ElementRef<HTMLElement>>('feedback');
  private readonly tokenList = viewChild<ElementRef<HTMLElement>>('tokenList');
  private sessionEpoch = 0;
  private autoCreateConsumed = false;
  constructor() {
    effect(() => {
      const profile = this.session.profile();
      untracked(() => {
        const epoch = ++this.sessionEpoch;
        this.store.resetForSession();
        if (profile) {
          const query = this.route?.snapshot.queryParamMap;
          const openFromRoute =
            !this.autoCreateConsumed &&
            query?.get('section') === 'tokens' &&
            Boolean(query.get('organizationId'));
          this.pendingTasks.run(async () => {
            await this.store.refresh();
            if (
              this.destroyRef.destroyed ||
              epoch !== this.sessionEpoch ||
              this.session.profile() !== profile ||
              this.store.state() !== 'ready'
            ) {
              return;
            }
            if (openFromRoute) {
              this.autoCreateConsumed = true;
              if (this.store.beginCreate()) this.focusAfterRender('firstField');
            }
          });
        }
      });
    });
    effect(() => {
      this.store.credential();
      this.clipboard.reset();
    });
    effect((onCleanup) => {
      const region = this.tokenList()?.nativeElement;
      this.tableOverflows.set(false);
      if (!region || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        this.tableOverflows.set(region.scrollWidth > region.clientWidth);
      });
      observer.observe(region);
      // Content and container sizes can change independently (pagination, zoom, viewport).
      if (region.firstElementChild) observer.observe(region.firstElementChild);
      onCleanup(() => {
        observer.disconnect();
      });
    });
  }
  /** The store's English scope line in the interface language; the permission name stays as is. */
  protected scopeLabel(scope: Parameters<TokenFormStore['scopeLabel']>[0]): string {
    const label = this.store.scopeLabel(scope);
    const comma = label.lastIndexOf(', ');
    if (comma < 0) return this.i18n.t(label);
    return `${label.slice(0, comma)}, ${this.i18n.t(label.slice(comma + 2))}`;
  }
  protected create(): void {
    if (this.store.beginCreate()) this.focusAfterRender('firstField');
  }
  protected revoke(id: string): void {
    if (this.store.beginRevoke(id)) this.focusAfterRender('firstField');
  }
  protected dismiss(): void {
    this.store.dismiss();
    this.focusAfterRender('heading');
  }
  protected async submit(): Promise<void> {
    if (this.store.submission.busy()) return;
    this.working.set(true);
    try {
      await this.store.submit();
    } finally {
      this.working.set(false);
    }
    if (!this.destroyRef.destroyed && !this.store.submission.problem())
      this.focusAfterRender('feedback');
  }
  private focusAfterRender(target: 'heading' | 'firstField' | 'feedback'): void {
    afterNextRender(
      () => {
        const element = this[target]()?.nativeElement ?? this.heading()?.nativeElement;
        if (element) this.focus.focusVia(element, 'program');
      },
      { injector: this.injector },
    );
  }
}
