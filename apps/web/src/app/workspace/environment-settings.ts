import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';

import { MutationRunner } from '../identity/mutation-runner';
import { T } from '../ui/i18n';

import { ResourceSettings } from './resource-settings';
import { required, slug } from './validators';
import { type Environment, WorkspaceApi } from './workspace-api';

const settingsForm = () =>
  new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [required, slug] }),
    protected: new FormControl(true, { nonNullable: true }),
  });

/**
 * An environment's name and protection (`environment.update`). Its kind and its failover policy
 * change nothing yet: they are sent back as they are, and offered once they do something.
 */
@Component({
  selector: 'sk-environment-settings',
  imports: [ReactiveFormsModule, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section aria-labelledby="environment-settings-title">
      <h2 id="environment-settings-title">{{ 'Settings' | t }}</h2>
      @if (runner.problem(); as problem) {
        <div class="feedback" role="alert">
          <p>{{ problem | t }}</p>
        </div>
      }
      @if (saved()) {
        <p role="status" class="feedback">{{ 'Settings saved.' | t }}</p>
      }
      <form [formGroup]="form" (ngSubmit)="save()" class="grid gap-4">
        <div>
          <label for="environment-settings-name">{{ 'Name' | t }}</label>
          <input
            id="environment-settings-name"
            formControlName="name"
            maxlength="40"
            autocomplete="off"
            spellcheck="false"
          />
        </div>
        <div class="flex items-start gap-2.5">
          <input
            id="environment-settings-protected"
            class="check"
            type="checkbox"
            formControlName="protected"
            aria-describedby="environment-settings-protected-hint"
          />
          <label for="environment-settings-protected" class="check-label mb-0">{{
            'Protected' | t
          }}</label>
        </div>
        <p id="environment-settings-protected-hint" class="hint">
          {{
            'Without protection, developers can deploy here, set secrets and open container sessions.'
              | t
          }}
        </p>
        <div>
          <button
            class="button"
            type="submit"
            [disabled]="runner.busy() || !!runner.cooldown() || form.invalid || form.pristine"
          >
            {{ (runner.busy() ? 'Saving…' : 'Save settings') | t }}
          </button>
        </div>
      </form>
    </section>
  `,
})
export class EnvironmentSettings extends ResourceSettings<Environment> {
  private readonly api = inject(WorkspaceApi);
  protected readonly form = settingsForm();

  constructor() {
    super();
    this.connect();
  }

  protected values(environment: Environment): object {
    return { name: environment.name, protected: environment.protected };
  }
  protected save(): Promise<void> {
    const { id, organizationId, projectId, kind, failoverPolicy } = this.current();
    const body = { ...this.form.getRawValue(), kind, failoverPolicy };
    return this.persist(body, (key) =>
      this.api.updateEnvironment(organizationId, projectId, id, body, key),
    );
  }
}
