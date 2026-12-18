import { FocusMonitor } from '@angular/cdk/a11y';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  type ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
} from '@angular/core';
import { Router } from '@angular/router';

import { Icon } from '../shell/icon';
import { Logo } from '../shell/logo';
import { I18n, LANGUAGES, T } from '../ui/i18n';
import { AccountDanger } from './account-danger';
import { AuthOptions } from './auth-options';
import { IdentityApi, newMutationKey } from './identity-api';
import { LegalGate } from './legal-gate';
import { MutationRunner } from './mutation-runner';
import { SessionStore } from './session-store';

/**
 * Shown instead of any page while the signed-in account has the current terms to accept (ADR
 * 0037, section 9): after a new version, or at the first sign-in of an account created on the
 * server. Until then every other request of the account is refused, so nothing else is shown.
 * Signing out stays at hand: accepting is never the only way out. So do the account's export and
 * deletion, the profile's own (ADR 0037, section 8), which the API serves without the terms: the
 * rights over one's data never wait for a new contract.
 */
@Component({
  selector: 'sk-legal-acceptance',
  imports: [AccountDanger, Icon, Logo, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <a class="skip-link" href="#main-content" (click)="skip($event)">{{ 'Skip to content' | t }}</a>
    <div class="auth-neutral flex min-h-dvh flex-col bg-black font-geist text-paper">
      <header class="flex items-center justify-between border-b border-white/8 px-[22px] py-3.5">
        <sk-logo />
        <div class="flex overflow-hidden rounded-lg border border-white/16 text-[11px] font-medium">
          @for (l of languages; track l) {
            <button
              type="button"
              class="px-[9px] py-[7px]"
              [class.bg-paper]="i18n.language() === l"
              [class.text-black]="i18n.language() === l"
              [class.text-fg3]="i18n.language() !== l"
              [attr.aria-pressed]="i18n.language() === l"
              (click)="i18n.use(l)"
            >
              {{ l.toUpperCase() }}
            </button>
          }
        </div>
      </header>
      <main
        id="main-content"
        tabindex="-1"
        class="flex flex-1 items-center justify-center px-5 py-14"
      >
        <div
          class="flex w-full max-w-[460px] flex-col gap-5 rounded-[20px] border border-line bg-black px-[30px] pt-[34px] pb-7 max-sm:px-5"
        >
          <div class="flex flex-col items-center gap-3 text-center">
            <span
              class="grid size-[46px] place-items-center rounded-[13px] border border-ctl bg-black"
              aria-hidden="true"
              ><sk-icon name="file-certificate" class="text-[22px]"
            /></span>
            <h1
              #heading
              tabindex="-1"
              class="text-[22px] leading-[1.15] font-normal tracking-[-0.02em] text-balance uppercase"
            >
              {{ 'Updated terms of service' | t }}
            </h1>
            <p class="max-w-[340px] text-[13.5px] leading-[1.55] text-balance text-[#B8B8BC]">
              {{
                'Read the terms of service of this installation, then accept them to continue. Until then, your account can only sign out, download its data or be deleted.'
                  | t
              }}
            </p>
          </div>
          @if (runner.problem(); as problem) {
            <div #feedback class="alert" role="alert" tabindex="-1">
              <sk-icon name="alert-triangle" class="text-[16px] text-rose" />
              <p class="flex-1">{{ problem | t }}</p>
            </div>
          }
          @if (terms(); as terms) {
            <div class="flex flex-col gap-3">
              <a
                [href]="terms.url"
                target="_blank"
                rel="noopener noreferrer"
                class="flex items-center justify-between gap-3 rounded-xl border border-ctl px-3.5 py-3 text-[13px] hover:bg-hover"
              >
                <span class="flex flex-col">
                  <span>{{ 'Terms of service' | t }}</span>
                  <span class="font-mono text-[11.5px] text-dim">{{
                    'Version {version}' | t: { version: terms.version }
                  }}</span>
                </span>
                <sk-icon name="external-link" class="text-[16px] text-silver" />
              </a>
              <div class="flex items-start gap-2.5">
                <input
                  id="legal-accept"
                  type="checkbox"
                  [checked]="accepted()"
                  [disabled]="runner.busy()"
                  (change)="tick(checkbox($event))"
                />
                <label
                  for="legal-accept"
                  class="pt-0.5 text-[12.5px] leading-normal text-[#C9C9CC]"
                  >{{
                    'I accept the terms of service, version {version}.'
                      | t: { version: terms.version }
                  }}</label
                >
              </div>
              @if (privacy(); as privacy) {
                <a
                  [href]="privacy.url"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="inline-flex items-center gap-1 self-start text-[12px] text-silver hover:underline"
                  >{{ 'How we process your data: the privacy policy' | t
                  }}<sk-icon name="external-link" class="text-[13px]"
                /></a>
              }
            </div>
          }
          <div class="flex flex-col gap-2.5">
            <button
              type="button"
              class="auth-cta"
              [disabled]="!accepted() || runner.busy() || !!runner.cooldown()"
              (click)="accept()"
            >
              {{ (runner.busy() ? 'Working…' : 'Accept and continue') | t }}
              <sk-icon name="arrow-narrow-right" class="text-[20px]" />
            </button>
            <button
              type="button"
              class="text-center text-[12.5px] text-dim hover:text-fg3"
              [disabled]="signingOut()"
              (click)="signOut()"
            >
              {{ 'Sign out' | t }}
            </button>
            @if (signOutFailed()) {
              <p class="text-center text-[12.5px] text-rose" role="alert">
                {{ 'Signing out did not complete. Try again.' | t }}
              </p>
            }
          </div>
          <div class="flex flex-col gap-3 border-t border-white/8 pt-4">
            <button
              type="button"
              class="flex items-center justify-between gap-2 text-left text-[12.5px] text-silver hover:text-paper"
              aria-controls="legal-account-data"
              [attr.aria-expanded]="leaving()"
              (click)="toggleLeaving()"
            >
              {{ 'Not accepting? Download your data or delete your account' | t }}
              <sk-icon
                name="chevron-down"
                class="shrink-0 text-[16px] transition-transform"
                [class.rotate-180]="leaving()"
              />
            </button>
            <!-- Mounted at the first opening, then only hidden: a deletion under way when the
                 section closes still signs the account out once it succeeds. -->
            @if (leavingOpened()) {
              <div id="legal-account-data" class="flex flex-col gap-3" [hidden]="!leaving()">
                <p class="text-[12.5px] leading-normal text-[#B8B8BC]">
                  {{
                    'An organization you alone own must be deleted before your account. Either accept the terms and delete it from its page, or ask the operator to delete it, servers included, at the address in the privacy policy.'
                      | t
                  }}
                </p>
                <sk-account-danger [organizationLinks]="false" />
              </div>
            }
          </div>
        </div>
      </main>
    </div>
  `,
})
export class LegalAcceptance {
  protected readonly i18n = inject(I18n);
  protected readonly languages = LANGUAGES;
  protected readonly runner = inject(MutationRunner);
  private readonly gate = inject(LegalGate);
  private readonly api = inject(IdentityApi);
  private readonly session = inject(SessionStore);
  private readonly options = inject(AuthOptions);
  private readonly router = inject(Router);
  private readonly focus = inject(FocusMonitor);
  private readonly injector = inject(Injector);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');
  private readonly feedback = viewChild<ElementRef<HTMLElement>>('feedback');
  protected readonly terms = computed(() =>
    this.gate.pending().find((document) => document.document === 'terms'),
  );
  /** Information, linked beside the terms; never a box to tick. */
  protected readonly privacy = computed(() => this.options.legal().privacy);
  /** The version the box was ticked for: it accepts that one only, never one shown later. */
  private readonly ticked = signal<string | null>(null);
  protected readonly accepted = computed(() => {
    const version = this.ticked();
    return version !== null && version === this.terms()?.version;
  });
  protected readonly signingOut = signal(false);
  protected readonly signOutFailed = signal(false);
  /** The account's export and deletion, shown on demand: accepting stays the way forward. */
  protected readonly leaving = signal(false);
  protected readonly leavingOpened = signal(false);

  protected toggleLeaving(): void {
    this.leaving.set(!this.leaving());
    if (this.leaving()) this.leavingOpened.set(true);
  }

  constructor() {
    void this.options.refresh();
    afterNextRender(() => {
      const element = this.heading()?.nativeElement;
      if (element) this.focus.focusVia(element, 'program');
    });
  }

  protected checkbox(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  protected tick(checked: boolean): void {
    this.ticked.set(checked ? (this.terms()?.version ?? null) : null);
  }

  protected async accept(): Promise<void> {
    const version = this.ticked();
    if (version === null || version !== this.terms()?.version) return;
    // Ticking the box again is a new attempt, after a refusal too.
    if (this.runner.restartRequired()) this.runner.reset();
    const outcome = await this.runner.run({ version }, () => this.api.acceptTerms(version));
    if (outcome.ok) {
      // The page the account was on comes back, and asks again what it needs.
      this.gate.clear();
      return;
    }
    if (this.runner.problemCode() === 'legal_version_changed') {
      // A newer version came meanwhile: show it, to be read and accepted.
      this.ticked.set(null);
      try {
        this.gate.set((await this.api.session()).pendingDocuments);
      } catch {
        // The refusal already says what happened; the next request tells the rest.
      }
    }
    afterNextRender(
      () => {
        const element = this.feedback()?.nativeElement;
        if (element) this.focus.focusVia(element, 'program');
      },
      { injector: this.injector },
    );
  }

  protected async signOut(): Promise<void> {
    if (this.signingOut()) return;
    this.signingOut.set(true);
    this.signOutFailed.set(false);
    try {
      await this.session.logout(newMutationKey());
      await this.router.navigateByUrl('/auth/login');
    } catch {
      this.signingOut.set(false);
      this.signOutFailed.set(true);
    }
  }

  protected skip(event: Event): void {
    event.preventDefault();
    const main = (event.target as HTMLElement).ownerDocument.getElementById('main-content');
    main?.focus();
    main?.scrollIntoView();
  }
}
