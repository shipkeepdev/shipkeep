import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  type ValidatorFn,
  Validators,
} from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';
import { SELECT_PARTS } from '../ui/select';
import { required } from '../workspace/validators';

import { AccessApi, type OrganizationRole, type Proof } from './access-api';
import { ORGANIZATION_ROLES, roleLabel } from './organization-roles';
import { ReauthForm, reauthControls } from './reauth-form';

const email: ValidatorFn = (control) => Validators.email(control);

/** Gives an existing account a role in the organization (SPEC 7), then goes back to its members. */
@Component({
  selector: 'sk-member-add-page',
  imports: [Icon, ReactiveFormsModule, ReauthForm, RouterLink, T, ...SELECT_PARTS],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      <div class="page-head">
        <div class="min-w-0">
          <h1 class="page-title">{{ 'Add a member' | t }}</h1>
          <div class="page-sub">
            {{ 'The account must already exist and have a verified email.' | t }}
          </div>
        </div>
        <a class="btn" [routerLink]="['/orgs', organizationId(), 'members']"
          ><sk-icon name="x" />{{ 'Cancel' | t }}</a
        >
      </div>
      <div class="card max-w-[720px] p-5">
        <sk-reauth-form
          prefix="member-add"
          [label]="'Add member' | t"
          [form]="form"
          [send]="add"
          (done)="added()"
        >
          <div class="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-2.5 max-sm:grid-cols-1">
            <div class="flex flex-col gap-1.5">
              <label for="member-add-email" class="text-[12px] text-fg3">{{ 'Email' | t }}</label>
              <input
                id="member-add-email"
                class="input"
                type="email"
                [formControl]="form.controls.email"
                maxlength="254"
                autocomplete="off"
                spellcheck="false"
              />
            </div>
            <div class="flex flex-col gap-1.5">
              <label for="member-add-role" class="text-[12px] text-fg3">{{ 'Role' | t }}</label>
              <sk-select id="member-add-role" [formControl]="form.controls.role">
                @for (role of roles; track role) {
                  <sk-option [value]="role" [label]="roleLabel(role) | t" />
                }
              </sk-select>
            </div>
          </div>
        </sk-reauth-form>
      </div>
    </div>
  `,
})
export class MemberAddPage {
  private readonly api = inject(AccessApi);
  private readonly router = inject(Router);
  readonly organizationId = input.required<string>();
  protected readonly roles = ORGANIZATION_ROLES;
  protected readonly roleLabel = roleLabel;
  protected readonly form = new FormGroup({
    email: new FormControl('', { nonNullable: true, validators: [required, email] }),
    role: new FormControl<OrganizationRole>('member', { nonNullable: true }),
    ...reauthControls(),
  });

  protected readonly add = (proof: Proof, key: string): Promise<void> => {
    const { email, role } = this.form.getRawValue();
    return this.api.addMember(this.organizationId(), { email, role, ...proof }, key);
  };

  protected added(): void {
    this.form.reset();
    // The list says it once: `info` is not kept in the history, so a reload does not repeat it.
    void this.router.navigate(['/orgs', this.organizationId(), 'members'], {
      info: { notice: 'Member added.' },
    });
  }
}
