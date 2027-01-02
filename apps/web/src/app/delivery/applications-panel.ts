import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { type ConfigIssue, parseShipkeepConfig } from '@shipkeep/config-schema';

import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { EnvironmentResources } from '../map/environment-resources';
import { Icon } from '../shell/icon';
import { IssueText } from '../ui/config-issue';
import { I18n, T } from '../ui/i18n';
import { Notice } from '../ui/notice';
import { recoverOnEdit } from '../workspace/form-recovery';

import { type Application, DeliveryApi, type EnvironmentRef } from './delivery-api';
import { DetachedVolumes } from './detached-volumes';
import { GithubApplicationForm } from './github-application-form';

/** Starting point for a new application: an image, a port and a health check. */
export const EXAMPLE_CONFIG = `version: 1
name: my-app
build:
  type: image
  image: nginx:1.27
run:
  port: 80
  healthcheck:
    path: /
# domains: [app.example.com]
# secrets: [DATABASE_URL]
`;

/** What an environment holds, and creating an application from a shipkeep.yml document. */
@Component({
  selector: 'sk-applications-panel',
  imports: [
    DetachedVolumes,
    EnvironmentResources,
    GithubApplicationForm,
    Icon,
    IssueText,
    ReactiveFormsModule,
    RouterLink,
    T,
  ],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-4">
      @if (opened()) {
        <a
          class="btn btn-sm self-start"
          [routerLink]="[]"
          [queryParams]="{ create: null }"
          queryParamsHandling="merge"
          ><sk-icon name="arrow-back-up" />{{ 'Back to the resources' | t }}</a
        >
        @if (launching(); as name) {
          <p role="status" class="note">
            {{ '{name} is created: its first deployment is starting…' | t: { name } }}
          </p>
        }
      } @else {
        <sk-environment-resources [environment]="environment()" />

        <sk-detached-volumes [environment]="environment()" />
      }

      @if (opened() === 'file') {
        <section
          class="card flex flex-col gap-3 p-5"
          aria-labelledby="applications-create-title"
          [style.border-color]="'rgba(255,92,92,0.35)'"
        >
          <div class="flex flex-wrap items-center gap-3.5">
            <span class="grid size-10 shrink-0 place-items-center rounded-[11px] border border-ctl"
              ><sk-icon name="file-code" class="text-[20px] text-fg"
            /></span>
            <div class="min-w-0 flex-[1_1_200px]">
              <h2
                id="applications-create-title"
                class="flex flex-wrap items-center gap-2 text-[14px] font-medium"
              >
                {{ 'From a shipkeep.yml' | t }}<span class="tag-ours">Shipkeep</span>
              </h2>
              <div class="mt-[3px] text-[12.5px] leading-[1.45] text-mute2">
                {{ 'Paste the file. Only image applications can be created for now.' | t }}
              </div>
            </div>
          </div>
          @if (runner.problem(); as problem) {
            <div class="alert" role="alert">{{ problem | t }}</div>
          }
          @if (issues().length) {
            <div class="alert" role="alert">
              <div>
                <p>{{ 'The configuration is invalid:' | t }}</p>
                <ul class="m-0 mt-1 list-disc pl-5">
                  @for (issue of issues(); track $index) {
                    <li>
                      <code class="font-mono">{{ issue.path || '/' }}</code>
                      {{ issue.message | issue }}
                    </li>
                  }
                </ul>
              </div>
            </div>
          }
          <form [formGroup]="form" (ngSubmit)="create()" class="flex flex-col gap-3">
            <label for="application-config" class="sr-only">shipkeep.yml</label>
            <textarea
              id="application-config"
              class="input min-h-56 font-mono text-[12px] leading-[1.75]"
              spellcheck="false"
              formControlName="config"
            ></textarea>
            <div>
              <button
                class="btn btn-primary"
                type="submit"
                [disabled]="runner.busy() || !!runner.cooldown()"
              >
                {{ (runner.busy() ? 'Creating…' : 'Create and deploy') | t
                }}<sk-icon name="arrow-right" />
              </button>
            </div>
          </form>
        </section>
      }

      @if (opened() === 'github') {
        <sk-github-application-form [environment]="environment()" (created)="launch($event)" />
      }
    </div>
  `,
})
export class ApplicationsPanel {
  private readonly api = inject(DeliveryApi);
  private readonly router = inject(Router);
  private readonly notice = inject(Notice);
  private readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  readonly environment = input.required<EnvironmentRef>();
  /** One creation form alone, from the New resource page: `github` or `file`; else what there is. */
  readonly opened = input<string | undefined>();
  /** The application whose first deployment is being asked for, by name. */
  protected readonly launching = signal<string | null>(null);
  protected readonly form = new FormGroup({
    config: new FormControl(EXAMPLE_CONFIG, { nonNullable: true }),
  });
  protected readonly issues = signal<readonly ConfigIssue[]>([]);
  /** Moves when the creation flow closes: a first deployment asked before then opens nothing. */
  #flow = 0;

  constructor() {
    recoverOnEdit(this.form, this.runner);
    inject(DestroyRef).onDestroy(() => {
      this.#flow++;
    });
    effect(() => {
      this.opened();
      this.#flow++;
    });
  }

  /**
   * A new application is deployed at once, and that deployment's page opens, where its steps and
   * its build output show as they happen. When the deployment cannot start, the application's page
   * opens instead, with its Deploy button, and the notice says why.
   */
  protected async launch(application: Application): Promise<void> {
    const ref = this.environment();
    const flow = this.#flow;
    this.launching.set(application.name);
    let reason: string | null = null;
    let deploymentId: string | null = null;
    try {
      deploymentId = (await this.api.deploy(ref, application.id)).deployment.id;
    } catch (error: unknown) {
      reason =
        error instanceof IdentityRequestError
          ? error.message
          : 'This request could not be completed. Try again shortly.';
    } finally {
      this.launching.set(null);
    }
    if (reason)
      this.notice.show(
        '{name} is created, but its first deployment could not start: {reason}',
        '',
        {
          name: application.name,
          reason: this.i18n.t(reason),
        },
      );
    // Left in the meantime (back to the list, or another page): stay where the user went.
    if (flow !== this.#flow) return;
    // The deployment's own page: its steps and its build output, as they happen.
    await this.router.navigate([
      '/orgs',
      ref.organizationId,
      'projects',
      ref.projectId,
      'environments',
      ref.environmentId,
      'applications',
      application.id,
      ...(deploymentId ? ['deployments', deploymentId] : []),
    ]);
  }

  protected async create(): Promise<void> {
    // The same schema the API applies: problems show before anything is sent.
    const parsed = parseShipkeepConfig(this.form.controls.config.value);
    if (!parsed.ok) {
      this.issues.set(parsed.issues.slice(0, 20));
      return;
    }
    this.issues.set([]);
    const config = parsed.config;
    const outcome = await this.runner.run(config, () =>
      this.api.createApplication(this.environment(), config),
    );
    if (!outcome.ok) return;
    this.form.controls.config.setValue(EXAMPLE_CONFIG);
    await this.launch(outcome.value);
  }
}
