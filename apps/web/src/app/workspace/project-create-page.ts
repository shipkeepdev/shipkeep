import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { recoverOnEdit } from './form-recovery';
import { required, slug } from './validators';
import { WorkspaceApi } from './workspace-api';

/** A new project, then its page: an environment comes next. */
@Component({
  selector: 'sk-project-create-page',
  imports: [Icon, ReactiveFormsModule, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      <div class="page-head">
        <div class="min-w-0">
          <h1 class="page-title">{{ 'New project' | t }}</h1>
          <div class="page-sub">
            {{
              'A project groups the environments of a client or a product. Each environment has its own resources, variables and rights.'
                | t
            }}
          </div>
        </div>
        <a class="btn" [routerLink]="['/orgs', organizationId(), 'projects']"
          ><sk-icon name="x" />{{ 'Cancel' | t }}</a
        >
      </div>
      <form
        [formGroup]="form"
        (ngSubmit)="create()"
        class="card flex max-w-[640px] flex-col gap-3 p-5"
      >
        @if (runner.problem(); as problem) {
          <div class="alert" role="alert">{{ problem | t }}</div>
        }
        <div class="grid grid-cols-2 gap-2.5 max-sm:grid-cols-1">
          <div class="flex flex-col gap-1.5">
            <label for="project-name" class="text-[12px] text-fg3">{{ 'Name' | t }}</label>
            <input
              id="project-name"
              class="input"
              formControlName="name"
              maxlength="80"
              autocomplete="off"
            />
          </div>
          <div class="flex flex-col gap-1.5">
            <label for="project-slug" class="text-[12px] text-fg3">{{ 'Identifier' | t }}</label>
            <input
              id="project-slug"
              class="input font-mono"
              formControlName="slug"
              maxlength="40"
              autocomplete="off"
              spellcheck="false"
              placeholder="client-lumen"
            />
          </div>
        </div>
        <div>
          <button
            class="btn btn-primary"
            type="submit"
            [disabled]="runner.busy() || !!runner.cooldown() || form.invalid"
          >
            {{ (runner.busy() ? 'Creating…' : 'Create project') | t }}
          </button>
        </div>
      </form>
    </div>
  `,
})
export class ProjectCreatePage {
  private readonly api = inject(WorkspaceApi);
  private readonly router = inject(Router);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  protected readonly form = new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [required] }),
    slug: new FormControl('', { nonNullable: true, validators: [required, slug] }),
  });

  constructor() {
    recoverOnEdit(this.form, this.runner);
  }

  protected async create(): Promise<void> {
    const value = this.form.getRawValue();
    const body = {
      name: value.name.trim(),
      slug: value.slug.trim(),
      // ADR 0031: a change from the interface is a pull request unless the project says otherwise.
      gitWriteMode: 'pull_request' as const,
    };
    const organizationId = this.organizationId();
    const outcome = await this.runner.run(body, (key) =>
      this.api.createProject(organizationId, body, key),
    );
    if (outcome.ok)
      await this.router.navigate(['/orgs', organizationId, 'projects', outcome.value.id]);
  }
}
