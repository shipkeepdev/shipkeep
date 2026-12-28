import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

import { AuthOptions } from '../identity/auth-options';
import { MutationRunner } from '../identity/mutation-runner';
import { SessionStore } from '../identity/session-store';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { Count, T } from '../ui/i18n';
import { Reveal } from '../ui/reveal';

import { recoverOnEdit } from './form-recovery';
import { required, slug } from './validators';
import { type OrganizationAllowance, WorkspaceApi } from './workspace-api';

/** A new organization, owned by who creates it (password re-authentication), then its Overview. */
@Component({
  selector: 'sk-organization-create-page',
  imports: [Count, Icon, ReactiveFormsModule, Reveal, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <div class="page-head">
        <div class="min-w-0">
          <h1 class="page-title">{{ 'New organization' | t }}</h1>
          <div class="page-sub max-w-[560px]">
            {{
              'It owns its servers, projects and members. To join one that exists, ask one of its administrators to add your account.'
                | t
            }}
          </div>
        </div>
        <a class="btn" routerLink="/orgs"><sk-icon name="x" />{{ 'Cancel' | t }}</a>
      </div>
      @if (session.state() === 'anonymous') {
        <p class="text-[13.5px] text-fg3">{{ 'Sign in to create an organization.' | t }}</p>
        <div>
          <a class="btn btn-primary" routerLink="/auth/login">{{ 'Sign in' | t }}</a>
        </div>
      } @else {
        <div class="card flex max-w-[640px] flex-col gap-3 p-5">
          @if (allowance(); as allowance) {
            @if (allowance.remaining === 0) {
              <div class="note note-warn" role="status">
                <sk-icon name="info-circle" class="text-amber" />
                <span>{{
                  'Your account owns as many organizations as it may on this installation. Ask its operator for more.'
                    | t
                }}</span>
              </div>
            } @else if (allowance.remaining !== null) {
              <p class="text-[12.5px] text-mute2" role="status">
                {{
                  allowance.remaining
                    | count
                      : 'You may create {n} more organization on this installation.'
                      : 'You may create {n} more organizations on this installation.'
                }}
              </p>
            }
          }
          @if (runner.problem(); as problem) {
            <div class="alert" role="alert">{{ problem | t }}</div>
          }
          <form [formGroup]="form" (ngSubmit)="create()" class="flex flex-col gap-3">
            <div class="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
              <div class="flex flex-col gap-1.5">
                <label for="organization-name" class="text-[12px] text-fg3">{{ 'Name' | t }}</label>
                <input
                  id="organization-name"
                  class="input"
                  formControlName="name"
                  maxlength="80"
                  autocomplete="organization"
                />
              </div>
              <div class="flex flex-col gap-1.5">
                <label for="organization-slug" class="text-[12px] text-fg3">{{
                  'Identifier' | t
                }}</label>
                <input
                  id="organization-slug"
                  class="input font-mono"
                  formControlName="slug"
                  maxlength="40"
                  autocomplete="off"
                  spellcheck="false"
                  aria-describedby="organization-slug-hint"
                />
                <p id="organization-slug-hint" class="text-[11.5px] text-dim">
                  {{ 'Lowercase letters, digits and hyphens. Used in URLs.' | t }}
                </p>
              </div>
            </div>
            <div class="flex max-w-[320px] flex-col gap-1.5">
              <label for="organization-password" class="text-[12px] text-fg3">{{
                'Your password' | t
              }}</label>
              <sk-reveal>
                <input
                  id="organization-password"
                  class="input"
                  formControlName="password"
                  type="password"
                  autocomplete="current-password"
                  aria-describedby="organization-password-hint"
                />
              </sk-reveal>
              <p id="organization-password-hint" class="text-[11.5px] text-dim">
                {{ 'Creating an organization makes you its owner, so it needs your password.' | t }}
              </p>
            </div>
            @if (dpa(); as dpa) {
              <div class="flex flex-col gap-1.5">
                <div class="flex items-start gap-2.5">
                  <input
                    id="organization-dpa"
                    class="check"
                    type="checkbox"
                    formControlName="dpa"
                    aria-describedby="organization-dpa-hint"
                  />
                  <label for="organization-dpa" class="check-label">{{
                    'I accept the data processing agreement, version {version}, for this organization.'
                      | t: { version: dpa.version }
                  }}</label>
                </div>
                <p id="organization-dpa-hint" class="text-[11.5px] text-dim">
                  {{
                    'It covers the personal data your applications send through this service, such as their logs.'
                      | t
                  }}
                  <a
                    [href]="dpa.url"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="inline-flex items-center gap-1 text-fg3 underline hover:text-fg"
                    >{{ 'Read the data processing agreement' | t
                    }}<sk-icon name="external-link" class="text-[12px]"
                  /></a>
                </p>
              </div>
            }
            <div>
              <button
                class="btn btn-primary"
                type="submit"
                [disabled]="runner.busy() || !!runner.cooldown() || form.invalid || full()"
              >
                {{ (runner.busy() ? 'Creating…' : 'Create organization') | t }}
              </button>
            </div>
          </form>
        </div>
      }
    </div>
  `,
})
export class OrganizationCreatePage {
  private readonly api = inject(WorkspaceApi);
  private readonly router = inject(Router);
  protected readonly session = inject(SessionStore);
  protected readonly runner = inject(MutationRunner);
  private readonly shell = inject(ShellContext);
  private readonly options = inject(AuthOptions);
  /** The DPA its creator accepts for a new organization, when the installation sets one (#711). */
  protected readonly dpa = computed(() => this.options.legal().dpa);
  /** What the account may still create (ADR 0037, section 7); null until read, or unread. */
  protected readonly allowance = signal<OrganizationAllowance | null>(null);
  protected readonly full = computed(() => this.allowance()?.remaining === 0);
  protected readonly form = new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [required] }),
    slug: new FormControl('', {
      nonNullable: true,
      validators: [required, slug],
    }),
    password: new FormControl('', { nonNullable: true, validators: [required] }),
    dpa: new FormControl(false, { nonNullable: true }),
  });

  constructor() {
    recoverOnEdit(this.form, this.runner);
    void this.options.refresh();
    // Required only when the installation sets a DPA; its answer may come after the page. A box
    // ticked for one version accepts no other: when another one shows, it is ticked again.
    let shown: string | null = null;
    effect(() => {
      const dpa = this.dpa();
      const control = this.form.controls.dpa;
      if ((dpa?.version ?? null) !== shown) {
        shown = dpa?.version ?? null;
        control.reset(false, { emitEvent: false });
      }
      control.setValidators(dpa ? [(box) => Validators.requiredTrue(box)] : []);
      // Not an edit by the person: a refusal on screen stays.
      control.updateValueAndValidity({ emitEvent: false });
    });
    void this.loadAllowance();
  }

  /** Without it, the form works as before: the server still refuses past the limit. */
  private async loadAllowance(): Promise<void> {
    try {
      this.allowance.set(await this.api.organizationAllowance());
    } catch {
      this.allowance.set(null);
    }
  }

  protected async create(): Promise<void> {
    const value = this.form.getRawValue();
    const dpa = this.dpa();
    const body = {
      name: value.name.trim(),
      slug: value.slug.trim(),
      password: value.password,
      ...(dpa ? { dpaVersion: dpa.version } : {}),
    };
    const outcome = await this.runner.run(body, (key) => this.api.createOrganization(body, key));
    // Not an edit: the refusal, if any, stays on screen until the person changes something.
    this.form.controls.password.reset('', { emitEvent: false });
    if (!outcome.ok) {
      // A new DPA came while the form was open: show it, to be read and accepted again.
      if (this.runner.problemCode() === 'legal_version_changed') {
        this.form.controls.dpa.reset(false, { emitEvent: false });
        void this.options.refresh();
      }
      return;
    }
    // Creation rotates the session; keep only its public fields.
    this.session.accept(outcome.value.session);
    // The frame's organization menu names the new one (#679).
    this.shell.invalidate();
    await this.router.navigate(['/orgs', outcome.value.organization.id]);
  }
}
