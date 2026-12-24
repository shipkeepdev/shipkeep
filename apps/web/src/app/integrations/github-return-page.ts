import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  type OnInit,
  signal,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { IdentityRequestError } from '../identity/identity-api';
import { Icon } from '../shell/icon';
import { Brand } from '../ui/brand';
import { T } from '../ui/i18n';

import {
  type ConnectedGithubApp,
  GithubApi,
  type GithubInstallation,
  type GithubRepositories,
} from './github-api';
import { GithubConnections } from './github-connections';
import { GithubRepositoryList } from './github-repository-list';

type Outcome =
  | { readonly kind: 'working'; readonly text: string }
  /** Something to say, and nothing more to do here. */
  | { readonly kind: 'said'; readonly text: string; readonly again?: boolean }
  | { readonly kind: 'not_connected'; readonly appUrl: string | null }
  | { readonly kind: 'installed'; readonly installation: GithubInstallation }
  | { readonly kind: 'replaced'; readonly app: ConnectedGithubApp };

const UNREACHABLE = 'GitHub could not be reached. Try again in a moment.';
/** What each refusal means on this page. */
const REFUSALS: Readonly<Record<string, string>> = {
  github_app_flow_invalid:
    'This link expired or was already used. Start again from the integrations.',
  github_app_exists: 'This link expired or was already used. Start again from the integrations.',
  github_app_limit: 'This organization already has 10 GitHub Apps. Remove one first.',
  github_app_missing: 'This organization has no GitHub App. Create it from the integrations.',
  github_installation_unknown:
    'GitHub knows no such installation of this organization’s Apps. If the App was deleted on GitHub, replace it from the integrations.',
  github_app_refused:
    'GitHub no longer accepts this App: it was deleted there, or its key was revoked. Replace it from the integrations.',
  github_app_replaced: 'This GitHub App was just replaced or removed. Install the one in place.',
};

/**
 * Where GitHub sends an owner back, for each thing they did there (ADR 0031, #844). GitHub opens
 * the same page for all of them, and says which in the URL:
 *
 * - the App was created: `code` and `state`, given to the control plane once, which stores the App;
 * - the App was installed, or its repositories changed: `installation_id`, with `setup_action`
 *   `install` or `update`. Anyone can write that URL, so the page shows what the control plane
 *   read from GitHub, never what the URL says;
 * - a member of a GitHub organization asked its owners to install it: `setup_action=request` alone.
 */
@Component({
  selector: 'sk-github-return-page',
  imports: [Brand, GithubConnections, GithubRepositoryList, Icon, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-[18px]">
      <div class="page-head">
        <div>
          <h1 class="page-title flex items-center gap-2.5">
            <sk-brand name="github" class="size-[22px]" />{{ 'GitHub App' | t }}
          </h1>
        </div>
      </div>
      <div class="card flex flex-col gap-3 p-5">
        <div role="status" class="flex flex-col gap-3">
          @switch (outcome().kind) {
            @case ('not_connected') {
              <p class="text-[13px] text-fg2">
                {{
                  'GitHub created the App, but Shipkeep could not keep it. Delete it on GitHub, then start again.'
                    | t
                }}
              </p>
            }
            @case ('installed') {
              @if (installation(); as installed) {
                <p class="text-[14px] font-medium">
                  {{ 'Installed on {account}' | t: { account: installed.accountLogin } }}
                </p>
                @if (installed.suspended) {
                  <div class="note text-[12.5px] text-mute2">
                    <sk-icon name="alert-triangle" class="text-[15px]" />
                    <span>{{
                      'GitHub suspends this installation: Shipkeep reaches none of its repositories until an owner of the account resumes it there.'
                        | t
                    }}</span>
                  </div>
                } @else {
                  <p class="text-[13px] text-fg2">
                    {{
                      (installed.repositorySelection === 'all'
                        ? 'Shipkeep can deploy from every repository of this account.'
                        : 'Shipkeep can deploy from the repositories you chose:'
                      ) | t
                    }}
                  </p>
                }
              }
            }
            @case ('replaced') {
              @if (replaced(); as app) {
                <p class="text-[14px] font-medium">
                  {{ 'Shipkeep now uses {name}' | t: { name: app.name } }}
                </p>
                <p class="text-[13px] text-fg2">
                  {{
                    'The key and the secrets of {name} are erased here. Two steps are left on GitHub:'
                      | t: { name: app.replaced?.name ?? '' }
                  }}
                </p>
              }
            }
            @default {
              <p class="text-[13px] text-fg2">{{ text() | t }}</p>
            }
          }
        </div>

        @if (outcome().kind === 'not_connected' && appUrl(); as url) {
          <a class="btn btn-sm w-fit" [href]="url" rel="noopener"
            ><sk-icon name="external-link" />{{ 'Open the App on GitHub' | t }}</a
          >
        }
        @if (replaced(); as app) {
          <ol class="m-0 flex list-none flex-col gap-3 p-0">
            <li class="flex flex-wrap items-center gap-2.5">
              <a
                class="btn btn-sm btn-primary"
                [href]="app.url + '/installations/new'"
                rel="noopener"
                ><sk-icon name="plus" />{{ 'Install the new App on repositories' | t }}</a
              >
              <span class="text-[12.5px] text-mute2">{{
                'Then connect its applications again.' | t
              }}</span>
            </li>
            @if (app.replaced; as old) {
              <li class="flex flex-wrap items-center gap-2.5">
                <a class="btn btn-sm" [href]="old.url" rel="noopener"
                  ><sk-icon name="external-link" />{{ 'Open the old App on GitHub' | t }}</a
                >
                <span class="text-[12.5px] text-mute2">{{
                  'Delete it there, in its settings.' | t
                }}</span>
              </li>
            }
          </ol>
        }
        @if (installation(); as installed) {
          @if (!installed.suspended) {
            @if (repositories(); as listing) {
              @if (listing.repositories.length) {
                <sk-github-repository-list
                  [repositories]="listing.repositories"
                  [truncated]="listing.truncated"
                />
              } @else {
                <p class="text-[12.5px] text-mute2">{{ 'It includes no repository.' | t }}</p>
              }
            } @else if (unlisted()) {
              <p class="text-[12.5px] text-mute2">
                {{ 'Its repositories could not be listed. They are in the integrations.' | t }}
              </p>
            } @else {
              <p class="text-[12.5px] text-mute2">{{ 'Reading the repositories…' | t }}</p>
            }
          }
        }
        @if (connecting()) {
          <sk-github-connections [organizationId]="organizationId()" />
        }
        @if (outcome().kind !== 'working') {
          <div class="flex flex-wrap gap-2.5">
            @if (retry()) {
              <button type="button" class="btn btn-sm" (click)="start()">
                {{ 'Try again' | t }}
              </button>
            }
            <a
              class="btn btn-sm w-fit"
              [routerLink]="['/orgs', organizationId(), 'integrations']"
              >{{ 'Back to the integrations' | t }}</a
            >
          </div>
        }
      </div>
    </div>
  `,
})
export class GithubReturnPage implements OnInit {
  private readonly api = inject(GithubApi);
  private readonly router = inject(Router);

  readonly organizationId = input.required<string>();
  /** GitHub's query parameters, bound from the URL under the names GitHub gives them. */
  readonly code = input<string>();
  readonly state = input<string>();
  readonly installation_id = input<string>();
  readonly setup_action = input<string>();

  protected readonly outcome = signal<Outcome>({
    kind: 'working',
    text: 'Connecting the App GitHub created…',
  });
  protected readonly repositories = signal<GithubRepositories | null>(null);
  protected readonly unlisted = signal(false);
  protected readonly installation = computed(() => {
    const outcome = this.outcome();
    return outcome.kind === 'installed' ? outcome.installation : null;
  });
  protected readonly replaced = computed(() => {
    const outcome = this.outcome();
    return outcome.kind === 'replaced' ? outcome.app : null;
  });
  protected readonly connecting = computed(
    () => this.installation() !== null && !this.installation()?.suspended,
  );
  protected readonly appUrl = computed(() => {
    const outcome = this.outcome();
    return outcome.kind === 'not_connected' ? outcome.appUrl : null;
  });
  protected readonly text = computed(() => {
    const outcome = this.outcome();
    return outcome.kind === 'said' || outcome.kind === 'working' ? outcome.text : '';
  });
  protected readonly retry = computed(() => {
    const outcome = this.outcome();
    return outcome.kind === 'said' && outcome.again === true;
  });

  ngOnInit(): void {
    this.start();
  }

  protected start(): void {
    const installationId = this.installation_id();
    if (installationId !== undefined) void this.check(installationId);
    else if (this.setup_action() === 'request')
      this.outcome.set({
        kind: 'said',
        text: 'Your request went to the owners of the GitHub organization. Nothing is installed until one of them accepts it on GitHub: the repositories then appear in the integrations.',
      });
    else void this.connect();
  }

  /** The installation GitHub sent the browser back with: the control plane asks GitHub for it. */
  private async check(given: string): Promise<void> {
    if (!/^[1-9]\d{0,15}$/.test(given) || !Number.isSafeInteger(Number(given))) {
      this.outcome.set({ kind: 'said', text: 'This is not a link from GitHub.' });
      return;
    }
    this.outcome.set({ kind: 'working', text: 'Asking GitHub about the installation…' });
    const organizationId = this.organizationId();
    let installation: GithubInstallation;
    try {
      installation = await this.api.checkInstallation(organizationId, Number(given));
    } catch (error: unknown) {
      this.outcome.set(checkRefused(error));
      return;
    }
    this.outcome.set({ kind: 'installed', installation });
    if (installation.suspended) return;
    try {
      const listing = await this.api.repositories(organizationId);
      const { installationId } = installation;
      this.repositories.set({
        ...listing,
        repositories: listing.repositories.filter((r) => r.installationId === installationId),
      });
    } catch {
      this.unlisted.set(true);
    }
  }

  private async connect(): Promise<void> {
    const code = this.code();
    const state = this.state();
    if (!code || !state) {
      this.outcome.set({ kind: 'said', text: REFUSALS['github_app_flow_invalid'] });
      return;
    }
    let app: ConnectedGithubApp;
    try {
      app = await this.api.connect(this.organizationId(), { code, state });
    } catch (error: unknown) {
      this.outcome.set(connectRefused(error));
      return;
    }
    if (app.replaced) {
      this.outcome.set({ kind: 'replaced', app });
      // The code and state leave the address bar: the link is used.
      await this.router.navigate([], { replaceUrl: true, queryParams: {} });
      return;
    }
    // The code and state leave the address bar with the page.
    await this.router.navigate(['/orgs', this.organizationId(), 'integrations'], {
      replaceUrl: true,
      queryParams: { app: app.appId },
    });
  }
}

function connectRefused(error: unknown): Outcome {
  if (!(error instanceof IdentityRequestError)) return { kind: 'said', text: UNREACHABLE };
  if (error.problem?.code === 'github_app_not_connected')
    return { kind: 'not_connected', appUrl: error.problem.appUrl ?? null };
  return { kind: 'said', text: REFUSALS[error.problem?.code ?? ''] ?? UNREACHABLE };
}

function checkRefused(error: unknown): Outcome {
  if (!(error instanceof IdentityRequestError))
    return { kind: 'said', text: UNREACHABLE, again: true };
  const known = REFUSALS[error.problem?.code ?? ''];
  if (known) return { kind: 'said', text: known };
  if (error.status === 401)
    return { kind: 'said', text: 'You are signed out. Sign in, then open this page again.' };
  // Whoever changes an installation on GitHub may not be an owner here. GitHub tells the control
  // plane by itself: nothing is lost.
  if (error.status === 404 || error.status === 403)
    return {
      kind: 'said',
      text: 'GitHub saved your change, and tells Shipkeep by itself: the repositories appear in the integrations in a moment. Only an owner of this organization can check it here.',
    };
  return { kind: 'said', text: UNREACHABLE, again: true };
}
