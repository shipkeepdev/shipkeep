import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { FormGroup } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

import type { Proof } from '../access/access-api';
import { ReauthForm, reauthControls } from '../access/reauth-form';
import { I18n, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { AuthHandoff } from './auth-form-store';
import { IdentityApi, IdentityRequestError, type OwnedOrganization } from './identity-api';
import { SessionStore } from './session-store';

type Step = 'idle' | 'export' | 'confirm' | 'delete';

/**
 * The account's danger zone (ADR 0037, section 8, #709): its data as a JSON download, and its
 * deletion. Both need the password and the second factor; the deletion also the address typed,
 * which the server checks before it issues the confirmation. A deleted account is erased seven
 * days later; until then, signing in offers to keep it.
 */
@Component({
  selector: 'sk-account-danger',
  imports: [ConfirmByName, ReauthForm, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3.5' },
  template: `
    @if (notice(); as text) {
      <p class="alert alert-ok" role="status">{{ text | t }}</p>
    }
    <div class="overflow-hidden rounded-2xl border border-[rgb(255_92_92/35%)] bg-black">
      <div class="flex items-center justify-between gap-4 px-5 py-4 max-sm:flex-wrap">
        <div>
          <div class="text-[13.5px]">{{ 'Export my data' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              'Your account, its sessions, API tokens, memberships and account events, as JSON. Never a secret. One export an hour.'
                | t
            }}
          </div>
        </div>
        @if (step() !== 'export') {
          <button class="btn" type="button" (click)="open('export')">{{ 'Export' | t }}</button>
        }
      </div>
      @if (step() === 'export') {
        <div class="border-t border-line2 bg-[#0a0a0b] px-5 py-4">
          <sk-reauth-form
            prefix="account-export"
            [label]="'Export' | t"
            [form]="exportForm"
            [send]="exportData"
            (done)="exported()"
          >
            <button secondary class="btn btn-sm" type="button" (click)="close()">
              {{ 'Cancel' | t }}
            </button>
          </sk-reauth-form>
        </div>
      }
      <div
        class="flex items-center justify-between gap-4 border-t border-line2 px-5 py-4 max-sm:flex-wrap"
      >
        <div>
          <div class="text-[13.5px]">{{ 'Delete my account' | t }}</div>
          <div class="mt-[3px] text-[12px] text-mute2">
            {{
              'It is erased seven days after you ask. Until then, signing in lets you keep it.' | t
            }}
          </div>
        </div>
        @if (step() !== 'confirm' && step() !== 'delete') {
          <button class="btn btn-danger" type="button" (click)="open('confirm')">
            {{ 'Delete' | t }}
          </button>
        }
      </div>
      @if (step() === 'confirm') {
        <div class="border-t border-line2 bg-[#0a0a0b] px-5 py-4">
          <sk-confirm-by-name
            [heading]="i18n.t('Delete your account?')"
            [resourceName]="email()"
            [fieldLabel]="i18n.t('Your email address')"
            [actionLabel]="i18n.t('Continue')"
            [busyLabel]="i18n.t('Working…')"
            [keepLabel]="i18n.t('Keep my account')"
            [typeLabel]="
              i18n.t(
                'Your sessions and API tokens end at once, and your memberships go with the account. Type your address to confirm:'
              )
            "
            (confirmed)="confirmed($event)"
            (cancelled)="close()"
          />
        </div>
      }
      @if (step() === 'delete') {
        <div class="border-t border-line2 bg-[#0a0a0b] px-5 py-4">
          @if (blocking(); as organizations) {
            <div class="alert mb-3" role="alert">
              <div>
                <p>
                  {{
                    'You alone own these organizations. Hand each one over to another owner, or delete it, first:'
                      | t
                  }}
                </p>
                <ul class="mt-2 flex flex-col gap-1">
                  @for (organization of organizations; track organization.id) {
                    <li>
                      @if (organizationLinks()) {
                        <a
                          class="underline"
                          [routerLink]="['/orgs', organization.id, 'organization']"
                          [queryParams]="{ section: 'danger' }"
                          >{{ organization.name }}</a
                        >
                      } @else {
                        <span>{{ organization.name }}</span>
                      }
                      <span class="font-mono text-mute2"> · {{ organization.slug }}</span>
                    </li>
                  }
                </ul>
              </div>
            </div>
            <button class="btn btn-sm" type="button" (click)="close()">{{ 'Close' | t }}</button>
          } @else {
            <sk-reauth-form
              prefix="account-delete"
              [label]="'Delete my account' | t"
              [form]="deleteForm"
              [send]="remove"
              (done)="removed()"
            >
              <button secondary class="btn btn-sm" type="button" (click)="close()">
                {{ 'Keep my account' | t }}
              </button>
            </sk-reauth-form>
          }
        </div>
      }
    </div>
  `,
})
export class AccountDanger {
  /**
   * Whether the organizations that hold a deletion back link to their pages: not where no other
   * page can open, as on the acceptance of new terms.
   */
  readonly organizationLinks = input(true);
  protected readonly i18n = inject(I18n);
  private readonly api = inject(IdentityApi);
  private readonly session = inject(SessionStore);
  private readonly handoff = inject(AuthHandoff);
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  protected readonly step = signal<Step>('idle');
  protected readonly notice = signal<string | null>(null);
  /** The organizations the account alone owns, when the server refused the deletion for them. */
  protected readonly blocking = signal<readonly OwnedOrganization[] | null>(null);
  protected readonly exportForm = new FormGroup(reauthControls());
  protected readonly deleteForm = new FormGroup(reauthControls());
  /** The address typed, sent with the request: the server's check is the one that counts. */
  #typed = '';
  #purgeAt: string | null = null;

  protected email(): string {
    return this.session.profile()?.email ?? '';
  }

  protected open(step: Step): void {
    this.close();
    this.notice.set(null);
    this.step.set(step);
  }

  protected close(): void {
    // A cancelled password or code must not wait in the form for the next opening.
    for (const form of [this.exportForm, this.deleteForm]) form.reset();
    this.#typed = '';
    this.blocking.set(null);
    this.step.set('idle');
  }

  protected readonly exportData = async (proof: Proof): Promise<void> => {
    const text = await this.api.exportAccount(proof);
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const link = this.document.createElement('a');
    link.href = url;
    link.download = `shipkeep-account-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  protected exported(): void {
    this.close();
    this.notice.set('Your data is downloaded.');
  }

  protected confirmed(typed: string): void {
    this.#typed = typed;
    this.step.set('delete');
  }

  protected readonly remove = async (proof: Proof): Promise<void> => {
    const userId = this.session.profile()?.userId;
    if (!userId) throw new IdentityRequestError(401);
    try {
      const confirmation = await this.api.confirmAccountDeletion(userId, this.#typed);
      this.#purgeAt = (await this.api.deleteAccount({ ...proof, confirmation })).purgeAt;
    } catch (error: unknown) {
      const organizations =
        error instanceof IdentityRequestError && error.problem?.code === 'account_sole_owner'
          ? error.problem.organizations
          : undefined;
      if (!organizations) throw error;
      this.blocking.set(organizations);
    }
  };

  protected async removed(): Promise<void> {
    if (this.blocking()) return;
    // Every session of the account ended with the request: sign-in says when it is erased.
    this.handoff.deleted.set(this.#purgeAt ?? '');
    this.session.clear();
    await this.router.navigateByUrl('/auth/login');
  }
}
