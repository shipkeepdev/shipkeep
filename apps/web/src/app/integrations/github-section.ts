import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';

import { GREEN } from '../dashboard/format';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import {
  type GithubApp,
  GithubApi,
  type GithubAppCreation,
  type GithubRepositories,
} from './github-api';
import { GithubConnections } from './github-connections';
import { GithubRepositoryList } from './github-repository-list';

/** What each refusal of a replacement means here, in the words of this page. */
const REFUSALS: Readonly<Record<string, string>> = {
  confirmation_name_mismatch: 'This is not the name of the App.',
  confirmation_rejected: 'The App changed meanwhile. Reload the page, then try again.',
  github_account_invalid: 'This is not a GitHub account name.',
};

/**
 * 16 Integrations, Git sources, live for GitHub (ADR 0031): the organization's own GitHub App, created by an
 * owner through GitHub's manifest flow, and the repositories its installations reach. An owner
 * replaces it with its name typed (#844), and connects its applications again. Other sources are
 * planned and said so, never shown as sample data.
 */
@Component({
  selector: 'sk-github-section',
  imports: [
    Brand,
    ConfirmByName,
    GithubConnections,
    GithubRepositoryList,
    Icon,
    NgTemplateOutlet,
    ReactiveFormsModule,
    T,
  ],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <section class="flex flex-col gap-3" aria-labelledby="github-title">
        <div>
          <h2 id="github-title" class="sec-title flex items-center gap-2">
            <sk-brand name="github" class="size-4" />GitHub
          </h2>
          <p class="sec-desc text-pretty">
            {{
              'A private GitHub App of this organization: it sends signed pushes and reads only the repositories you install it on.'
                | t
            }}
          </p>
        </div>

        @if (unread()) {
          <div class="alert flex-wrap items-center justify-between" role="alert">
            <span>{{ 'The GitHub integration could not be read.' | t }}</span>
            <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
          </div>
        }

        @if (loaded()) {
          @if (app(); as connected) {
            <div class="card flex flex-col gap-4 p-5">
              <div class="flex flex-wrap items-center gap-3.5">
                <span
                  class="grid size-10 shrink-0 place-items-center rounded-[11px] border border-ctl"
                  ><sk-brand name="github" class="size-5 text-fg"
                /></span>
                <div class="min-w-0 flex-[1_1_220px]">
                  <div class="flex flex-wrap items-center gap-2 text-[14px] font-medium">
                    {{ connected.name }}
                    <span class="pill"
                      ><span class="dot" [style.background]="green"></span
                      >{{ 'Connected' | t }}</span
                    >
                  </div>
                  <div class="mt-[3px] text-[12.5px] text-mute2">
                    {{ 'On the GitHub account {owner}' | t: { owner: connected.ownerLogin } }}
                  </div>
                </div>
                <div class="flex flex-wrap gap-2">
                  <a class="btn btn-sm" [href]="installUrl(connected)" rel="noopener"
                    ><sk-icon name="plus" />{{ 'Install on repositories' | t }}</a
                  >
                  <a class="btn btn-sm" [href]="connected.url" rel="noopener"
                    ><sk-icon name="external-link" />{{ 'Open on GitHub' | t }}</a
                  >
                  @if (owner()) {
                    <button
                      type="button"
                      class="btn btn-sm"
                      [attr.aria-expanded]="replacing()"
                      [disabled]="runner.busy()"
                      (click)="replacing() ? keep() : open()"
                    >
                      {{ 'Replace' | t }}
                    </button>
                  }
                </div>
              </div>

              @if (replacing()) {
                <div class="flex flex-col gap-3 border-t border-line2 pt-4">
                  @if (problem(); as text) {
                    <div class="alert max-w-[640px]" role="alert">{{ text | t }}</div>
                  }
                  <form
                    [formGroup]="form"
                    class="flex flex-col gap-3"
                    (submit)="$event.preventDefault()"
                  >
                    <ng-container *ngTemplateOutlet="where" />
                  </form>
                  <sk-confirm-by-name
                    [heading]="'Replace {name}?' | t: { name: connected.name }"
                    [resourceName]="connected.name"
                    [fieldLabel]="'The name of the App' | t"
                    [actionLabel]="'Replace it on GitHub' | t"
                    [busyLabel]="'Opening GitHub…' | t"
                    [keepLabel]="'Keep it' | t"
                    [typeLabel]="'Type its name to confirm:' | t"
                    [busy]="runner.busy()"
                    [blocked]="!!runner.cooldown()"
                    (confirmed)="replace(connected, $event)"
                    (cancelled)="keep()"
                  >
                    <p class="mb-2">
                      {{
                        'For an App deleted on GitHub, or whose key may be known to someone else. It stays in place until GitHub has created the new one; Shipkeep then erases its key and its secrets.'
                          | t
                      }}
                    </p>
                    <ul class="mb-2 flex list-disc flex-col gap-1 pl-5">
                      <li>
                        {{
                          'Your applications keep running, and a build under way finishes. A deployment that still has to fetch its repository fails.'
                            | t
                        }}
                      </li>
                      @if (following(); as names) {
                        @if (names.length) {
                          <li>
                            {{
                              'These stop following their repository until you install the new App there and connect them again here:'
                                | t
                            }}
                            <span class="text-fg">{{ names.join(', ') }}</span>
                          </li>
                        } @else {
                          <li>{{ 'No application is deployed from a repository.' | t }}</li>
                        }
                      } @else {
                        <li>
                          {{
                            'Applications deployed from a repository stop following it until you install the new App there and connect them again here.'
                              | t
                          }}
                        </li>
                      }
                      <li>
                        {{
                          'The old App stays on your GitHub account: delete it there afterwards.'
                            | t
                        }}
                      </li>
                    </ul>
                  </sk-confirm-by-name>
                </div>
              }

              @if (owner()) {
                <sk-github-connections [organizationId]="organizationId()" />
              }

              <div class="border-t border-line2 pt-4">
                <h3 class="mb-2 text-[13px] font-medium text-fg2">{{ 'Repositories' | t }}</h3>
                @if (reposUnread()) {
                  <div class="alert flex-wrap items-center justify-between" role="alert">
                    <span>{{ 'GitHub could not be reached. Try again in a moment.' | t }}</span>
                    <button type="button" class="btn btn-sm" (click)="loadRepositories()">
                      {{ 'Try again' | t }}
                    </button>
                  </div>
                } @else if (repositories(); as listing) {
                  @if (listing.unreachable.length) {
                    <div class="note mb-2 text-[12px] text-mute2">
                      <sk-icon name="alert-triangle" class="text-[15px]" />
                      <span>{{
                        'GitHub did not answer for {n} installation(s), removed or suspended there.'
                          | t: { n: listing.unreachable.length }
                      }}</span>
                    </div>
                  }
                  @if (listing.repositories.length) {
                    <sk-github-repository-list
                      [repositories]="listing.repositories"
                      [truncated]="listing.truncated"
                    />
                  } @else {
                    <div
                      class="rounded-2xl border border-dashed border-ctl p-6 text-center text-[13px] text-mute2"
                    >
                      {{
                        'No repository yet: install the App on the repositories Shipkeep may deploy from.'
                          | t
                      }}
                    </div>
                  }
                } @else {
                  <p class="text-[12.5px] text-mute2">{{ 'Reading the repositories…' | t }}</p>
                }
              </div>
            </div>
          } @else {
            <div class="card flex flex-col gap-4 p-5">
              <div class="flex flex-wrap items-center gap-3.5">
                <span
                  class="grid size-10 shrink-0 place-items-center rounded-[11px] border border-ctl"
                  ><sk-brand name="github" class="size-5 text-fg"
                /></span>
                <div class="min-w-0 flex-[1_1_220px]">
                  <div class="text-[14px] font-medium">{{ 'GitHub App' | t }}</div>
                  <div class="mt-[3px] text-[12.5px] leading-[1.45] text-mute2">
                    {{
                      'GitHub creates it in about a minute, then you choose the repositories it may read.'
                        | t
                    }}
                  </div>
                </div>
              </div>
              @if (owner()) {
                @if (runner.problem(); as problem) {
                  <div class="alert" role="alert">{{ problem | t }}</div>
                }
                <form [formGroup]="form" (ngSubmit)="create()" class="flex flex-col gap-3">
                  <ng-container *ngTemplateOutlet="where" />
                  <div>
                    <button
                      class="btn btn-primary"
                      type="submit"
                      [disabled]="runner.busy() || !!runner.cooldown()"
                    >
                      {{ (runner.busy() ? 'Opening GitHub…' : 'Create the GitHub App') | t
                      }}<sk-icon name="arrow-right" />
                    </button>
                  </div>
                </form>
              } @else {
                <p class="text-[12.5px] text-mute2">
                  {{ 'An owner of the organization creates it.' | t }}
                </p>
              }
            </div>
          }
        } @else if (!unread()) {
          <p class="text-[12.5px] text-mute2">{{ 'Loading…' | t }}</p>
        }
      </section>

      <ng-template #where [formGroup]="form">
        <fieldset class="m-0 flex flex-col gap-2 border-0 p-0">
          <legend class="mb-1 text-[12.5px] text-mute2">
            {{ 'Where GitHub creates the App' | t }}
          </legend>
          <label class="flex items-center gap-2 text-[13px]">
            <input type="radio" formControlName="owner" value="user" />
            {{ 'My GitHub account' | t }}
          </label>
          <label class="flex items-center gap-2 text-[13px]">
            <input type="radio" formControlName="owner" value="organization" />
            {{ 'A GitHub organization' | t }}
          </label>
        </fieldset>
        @if (form.controls.owner.value === 'organization') {
          <div class="flex flex-col gap-1">
            <label for="github-organization" class="text-[12.5px] text-mute2">{{
              'GitHub organization' | t
            }}</label>
            <input
              id="github-organization"
              class="input max-w-xs font-mono text-[12.5px]"
              formControlName="githubOrganization"
              autocomplete="off"
              spellcheck="false"
              maxlength="39"
            />
          </div>
        }
      </ng-template>

      <div class="note text-[12px] text-mute2">
        <sk-icon name="info-circle" class="text-[15px]" />
        <span>{{ 'GitLab, Gitea and Bitbucket are planned.' | t }}</span>
      </div>
    </div>
  `,
})
export class GithubSection {
  private readonly api = inject(GithubApi);
  private readonly shell = inject(ShellContext);
  private readonly document = inject(DOCUMENT);
  protected readonly runner = inject(MutationRunner);
  protected readonly green = GREEN;

  readonly organizationId = input.required<string>();

  protected readonly app = signal<GithubApp | null>(null);
  protected readonly loaded = signal(false);
  protected readonly unread = signal(false);
  protected readonly repositories = signal<GithubRepositories | null>(null);
  protected readonly reposUnread = signal(false);
  protected readonly owner = computed(() => this.shell.role() === 'owner');
  protected readonly replacing = signal(false);
  /** The applications deployed from a repository, by name; null while they are not known. */
  protected readonly following = signal<readonly string[] | null>(null);
  protected readonly problem = computed(
    () => REFUSALS[this.runner.problemCode() ?? ''] ?? this.runner.problem(),
  );
  protected readonly form = new FormGroup({
    owner: new FormControl<'user' | 'organization'>('user', { nonNullable: true }),
    githubOrganization: new FormControl('', { nonNullable: true }),
  });
  private revision = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      untracked(() => {
        this.app.set(null);
        this.loaded.set(false);
        this.repositories.set(null);
        this.keep();
        void this.load();
      });
    });
  }

  /** Reads the App, then its repositories; a stale answer is dropped. */
  async load(): Promise<void> {
    const revision = ++this.revision;
    const organizationId = this.organizationId();
    try {
      const app = await this.api.app(organizationId);
      if (revision !== this.revision) return;
      this.app.set(app);
      this.loaded.set(true);
      this.unread.set(false);
      if (app) await this.loadRepositories();
    } catch {
      if (revision === this.revision) this.unread.set(true);
    }
  }

  async loadRepositories(): Promise<void> {
    const revision = this.revision;
    try {
      const listing = await this.api.repositories(this.organizationId());
      if (revision !== this.revision) return;
      this.repositories.set(listing);
      this.reposUnread.set(false);
    } catch {
      if (revision === this.revision) this.reposUnread.set(true);
    }
  }

  protected installUrl(app: GithubApp): string {
    return `${app.url}/installations/new`;
  }

  /**
   * Asks the control plane for the manifest, then posts it to GitHub, which creates the App and
   * sends the owner back to the integrations' GitHub page. The form is built here because GitHub
   * reads the manifest from a form field, never from a URL.
   */
  protected async create(): Promise<void> {
    const body = this.where();
    const outcome = await this.runner.run(body, () =>
      this.api.startManifest(this.organizationId(), body),
    );
    if (outcome.ok) this.leave(outcome.value);
  }

  /** Opens the replacement, and names the applications it concerns. */
  protected open(): void {
    this.runner.reset();
    this.replacing.set(true);
    this.following.set(null);
    const organizationId = this.organizationId();
    this.api.connections(organizationId).then(
      ({ items, truncated }) => {
        // A list cut short would name some as if they were all.
        if (organizationId === this.organizationId() && !truncated)
          this.following.set(items.map((item) => item.name));
      },
      () => undefined,
    );
  }

  protected keep(): void {
    this.replacing.set(false);
    this.runner.reset();
  }

  /** The same flow as a first App, once its name is confirmed: the App in place stays until then. */
  protected async replace(app: GithubApp, name: string): Promise<void> {
    const where = this.where();
    if (this.runner.restartRequired()) this.runner.reset();
    const outcome = await this.runner.run({ replace: app.appId, ...where }, () =>
      this.api.startReplacement(this.organizationId(), app, name, where),
    );
    if (outcome.ok) this.leave(outcome.value);
  }

  private where() {
    const { owner, githubOrganization } = this.form.getRawValue();
    return owner === 'organization'
      ? { owner, githubOrganization: githubOrganization.trim() }
      : { owner };
  }

  /** Posts the manifest to GitHub: the browser leaves with it. */
  private leave(creation: GithubAppCreation): void {
    const target = new URL(creation.url);
    // Only GitHub: the form leaves the control plane, and the CSP allows no other target.
    if (target.origin !== 'https://github.com') return;
    const form = this.document.createElement('form');
    form.method = 'post';
    form.action = target.href;
    const field = this.document.createElement('input');
    field.type = 'hidden';
    field.name = 'manifest';
    field.value = creation.manifest;
    form.append(field);
    this.document.body.append(form);
    form.submit();
  }
}
