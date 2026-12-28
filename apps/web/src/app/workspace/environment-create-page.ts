import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  untracked,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

import { PageCrumbs } from '../dashboard/page-crumbs';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { T } from '../ui/i18n';

import { recoverOnEdit } from './form-recovery';
import { required } from './validators';
import { WorkspaceApi } from './workspace-api';

/** A new environment of a project, protected by default (SPEC 7), then its page. */
@Component({
  selector: 'sk-environment-create-page',
  imports: [Icon, ReactiveFormsModule, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      <div class="page-head">
        <div class="min-w-0">
          <h1 class="page-title">{{ 'New environment' | t }}</h1>
          <div class="page-sub">
            {{ 'Each environment has its own resources, variables and rights.' | t }}
          </div>
        </div>
        <a class="btn" [routerLink]="project()"><sk-icon name="x" />{{ 'Cancel' | t }}</a>
      </div>
      <form
        [formGroup]="form"
        (ngSubmit)="create()"
        class="card flex max-w-[640px] flex-col gap-3 p-5"
      >
        @if (runner.problem(); as problem) {
          <div class="alert" role="alert">{{ problem | t }}</div>
        }
        <div class="flex flex-col gap-1.5">
          <label for="environment-name" class="text-[12px] text-fg3">{{ 'Name' | t }}</label>
          <input
            id="environment-name"
            class="input font-mono"
            formControlName="name"
            maxlength="40"
            autocomplete="off"
            placeholder="production"
          />
        </div>
        <label class="check-label flex items-start gap-2.5" for="environment-protected">
          <input
            id="environment-protected"
            type="checkbox"
            class="check"
            formControlName="protected"
          />
          {{ 'Protected: only administrators deploy and set secrets' | t }}
        </label>
        <div>
          <button
            class="btn btn-primary"
            type="submit"
            [disabled]="runner.busy() || !!runner.cooldown() || form.invalid"
          >
            {{ (runner.busy() ? 'Creating…' : 'Create environment') | t }}
          </button>
        </div>
      </form>
    </div>
  `,
})
export class EnvironmentCreatePage {
  private readonly api = inject(WorkspaceApi);
  private readonly router = inject(Router);
  private readonly shell = inject(ShellContext);
  private readonly crumbs = inject(PageCrumbs);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly projectId = input.required<string>();
  protected readonly project = computed(() => [
    '/orgs',
    this.organizationId(),
    'projects',
    this.projectId(),
  ]);
  protected readonly form = new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [required] }),
    protected: new FormControl(true, { nonNullable: true }),
  });

  constructor() {
    recoverOnEdit(this.form, this.runner);
    effect(() => {
      const name = this.shell.projects().find((one) => one.id === this.projectId())?.name;
      const trail = [
        { label: 'Projects', link: ['/orgs', this.organizationId(), 'projects'] },
        ...(name ? [{ label: name, raw: true, link: this.project() }] : []),
        { label: 'New environment' },
      ];
      untracked(() => {
        this.crumbs.set(trail);
      });
    });
  }

  protected async create(): Promise<void> {
    const value = this.form.getRawValue();
    const body = {
      name: value.name.trim(),
      protected: value.protected,
      kind: 'standard' as const,
      failoverPolicy: 'none' as const,
    };
    const [organizationId, projectId, project] = [
      this.organizationId(),
      this.projectId(),
      this.project(),
    ];
    const outcome = await this.runner.run(body, (key) =>
      this.api.createEnvironment(organizationId, projectId, body, key),
    );
    if (outcome.ok) await this.router.navigate([...project, 'environments', outcome.value.id]);
  }
}
