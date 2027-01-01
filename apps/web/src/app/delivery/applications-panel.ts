import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { type ConfigIssue, parseShipkeepConfig } from '@shipkeep/config-schema';

import { applicationStatus, type ApplicationStatus } from '../dashboard/format';
import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';

import { Icon } from '../shell/icon';
import { IssueText } from '../ui/config-issue';
import { I18n, T } from '../ui/i18n';
import { Notice } from '../ui/notice';
import { PulseTrace } from '../ui/pulse';
import { Collection } from '../workspace/collection';
import { recoverOnEdit } from '../workspace/form-recovery';

import {
  type Application,
  DeliveryApi,
  type Deployment,
  type EnvironmentRef,
  type ListedApplication,
} from './delivery-api';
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

/** How often the list follows a running deployment. */
const FOLLOW_MS = 4000;
const UNFINISHED = (state: Deployment['state']): boolean =>
  state !== 'succeeded' && state !== 'failed' && state !== 'cancelled' && state !== 'rolled_back';

/** Applications of an environment, and creating one from a shipkeep.yml document. */
@Component({
  selector: 'sk-applications-panel',
  imports: [
    DetachedVolumes,
    GithubApplicationForm,
    Icon,
    IssueText,
    ReactiveFormsModule,
    RouterLink,
    T,
    PulseTrace,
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
        <div class="flex flex-col gap-2.5">
          <div class="flex items-baseline justify-between gap-3">
            <span class="text-[14px] font-medium">{{ 'Resources' | t }}</span>
          </div>
          <div class="card overflow-x-auto">
            <div class="min-w-[620px]">
              <div [class]="columns + ' grid-table th px-[18px] py-[11px]'">
                <span>{{ 'Name' | t }}</span
                ><span>{{ 'Type' | t }}</span
                ><span>{{ 'Source' | t }}</span
                ><span>{{ 'State' | t }}</span
                ><span>{{ 'Deployed' | t }}</span>
              </div>
              @switch (list.state()) {
                @case ('loading') {
                  <p
                    role="status"
                    class="border-t border-line2 px-[18px] py-3 text-[12.5px] text-mute2"
                  >
                    {{ 'Loading…' | t }}
                  </p>
                }
                @case ('failed') {
                  <p
                    role="alert"
                    class="border-t border-line2 px-[18px] py-3 text-[12.5px] text-rose"
                  >
                    {{ list.problem() | t }}
                  </p>
                }
                @default {
                  @for (application of list.items(); track application.id) {
                    @let last = latest().get(application.id);
                    @let s = shown().get(application.id) ?? null;
                    <div
                      [class]="
                        columns +
                        ' relative grid-table border-t border-line2 px-[18px] py-3 text-[12.5px] hover:bg-[#0a0a0b]'
                      "
                    >
                      <span class="flex min-w-0 items-center gap-[7px] text-fg2"
                        ><sk-icon name="box" class="text-[15px] text-mute" /><a
                          [routerLink]="['applications', application.id]"
                          class="truncate after:absolute after:inset-0"
                          >{{ application.name }}</a
                        ></span
                      >
                      <span class="text-fg2">{{ 'Application' | t }}</span>
                      <span class="truncate font-mono text-fg2">{{ image(application) }}</span>
                      @if (s) {
                        <span class="flex min-w-0 flex-col">
                          <span class="flex items-center gap-[7px]" [style.color]="s.color"
                            ><sk-pulse [status]="s" column />{{ s.label | t }}</span
                          >
                          @if (s.last; as outcome) {
                            <span class="truncate pl-[49px] text-[11.5px] text-mute">{{
                              'last deployment: {state}' | t: { state: (outcome | t) }
                            }}</span>
                          }
                        </span>
                      } @else {
                        <span class="text-dim">{{ 'never deployed' | t }}</span>
                      }
                      <span class="text-dim">{{
                        last
                          ? (last.finishedAt ?? last.startedAt).slice(0, 16).replace('T', ' ')
                          : '—'
                      }}</span>
                    </div>
                  } @empty {
                    <p class="border-t border-line2 px-[18px] py-3 text-[12.5px] text-mute2">
                      {{ 'No application yet.' | t }}
                    </p>
                  }
                }
              }
            </div>
          </div>
        </div>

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
  /** One creation form alone, from the New resource page: `github` or `file`; else the list. */
  readonly opened = input<string | undefined>();
  /** The application whose first deployment is being asked for, by name. */
  protected readonly launching = signal<string | null>(null);
  protected readonly list = new Collection<ListedApplication>(() =>
    this.api.applications(this.environment()),
  );
  protected readonly form = new FormGroup({
    config: new FormControl(EXAMPLE_CONFIG, { nonNullable: true }),
  });
  protected readonly issues = signal<readonly ConfigIssue[]>([]);
  protected readonly columns =
    'grid-cols-[minmax(0,1.5fr)_minmax(0,0.9fr)_minmax(0,1.3fr)_minmax(0,0.9fr)_minmax(0,0.9fr)]';
  /** The latest deployment of each application, for the date and to follow one under way. */
  protected readonly latest = signal<ReadonlyMap<string, Deployment>>(new Map());
  /** What each application does now, for the state column: not only how its last deployment ended. */
  protected readonly shown = signal<ReadonlyMap<string, ApplicationStatus>>(new Map());
  /** Moves after each attempt to follow a running deployment, failed ones included. */
  private readonly followed = signal(0);
  /** The environment the listed items belong to; null while another one's list is replaced. */
  private readonly loadedFor = signal<EnvironmentRef | null>(null);
  #revision = 0;
  #loads = 0;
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
    effect(() => {
      const ref = this.environment();
      // Until the new list arrives, the items are another environment's: ask nothing about them.
      untracked(() => {
        this.loadedFor.set(null);
        this.latest.set(new Map());
        this.shown.set(new Map());
        // A deployment batch still pending for the previous environment must not land here.
        ++this.#revision;
      });
      void untracked(() => this.reload(ref));
    });
    // While a deployment of one of them runs, the list follows it: its state changes by itself.
    effect((onCleanup) => {
      this.followed();
      if (this.opened()) return;
      const running = [...this.latest().values()].some((deployment) =>
        UNFINISHED(deployment.state),
      );
      if (!running) return;
      const ref = this.environment();
      // The next attempt comes after this one settles, even when it failed and changed nothing.
      const timer = setTimeout(() => {
        void this.reload(ref, true).finally(() => {
          this.followed.update((n) => n + 1);
        });
      }, FOLLOW_MS);
      onCleanup(() => {
        clearTimeout(timer);
      });
    });
    effect(() => {
      const ref = this.loadedFor();
      const apps = this.list.items();
      if (!ref) return;
      const revision = ++this.#revision;
      void Promise.all(
        apps.map(async (app) => {
          const deployments = await this.api.deployments(ref, app.id).catch(() => null);
          // A failed read keeps what was known so far, and a running deployment is asked again.
          if (!deployments)
            return {
              id: app.id,
              latest: untracked(() => this.latest().get(app.id)),
              shown: untracked(() => this.shown().get(app.id)),
            };
          return {
            id: app.id,
            latest: deployments.at(0),
            shown: applicationStatus(deployments, app.serving),
          };
        }),
      ).then((rows) => {
        if (revision !== this.#revision) return;
        this.latest.set(
          new Map(rows.flatMap(({ id, latest }) => (latest ? [[id, latest] as const] : []))),
        );
        this.shown.set(
          new Map(rows.flatMap(({ id, shown }) => (shown ? [[id, shown] as const] : []))),
        );
      });
    });
  }

  /**
   * Every refresh of the list goes through here. Only a list that loaded, for the latest request
   * and the environment still shown, belongs to `ref`: a failed or superseded refresh leaves
   * another environment's items, which must not be asked about.
   */
  private async reload(ref: EnvironmentRef, quiet = false): Promise<void> {
    const load = ++this.#loads;
    const applied = await this.list.refresh(quiet);
    if (applied && load === this.#loads && this.environment() === ref) this.loadedFor.set(ref);
  }

  /** What the application deploys: its repository and branch, or its image. */
  protected image(application: Application): string {
    if (application.repository)
      return `${application.repository.fullName} · ${application.repository.branch}`;
    const build = (application.config as { build?: { image?: unknown } }).build;
    return typeof build?.image === 'string' ? build.image : application.source;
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
