import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  ElementRef,
  inject,
  Injector,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';

import { AMBER, GREEN, GREY, type Status } from '../dashboard/format';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { Count, I18n, LocalDate, T } from '../ui/i18n';
import { ScrollRegion } from '../ui/scroll-region';
import { ConfirmByName } from '../workspace/confirm-by-name';

import {
  type GithubApp,
  GithubApi,
  type GithubAppCreation,
  type GithubRepositories,
  type InstalledGithubApp,
  type RepositoryConnection,
} from './github-api';
import { GithubConnections } from './github-connections';
import { GithubRepositoryList } from './github-repository-list';

/** What each refusal means here, in the words of this page. */
const REFUSALS: Readonly<Record<string, string>> = {
  confirmation_name_mismatch: 'This is not the name of the App.',
  confirmation_rejected: 'The App changed meanwhile. Reload the page, then try again.',
  github_account_invalid: 'This is not a GitHub account name.',
  github_app_limit: 'This organization already has 10 GitHub Apps. Remove one first.',
};
/** As many as the server allows (ADR 0042). */
const MAX_APPS = 10;

/** Where GitHub creates the App: the account that then owns it. */
const PLACES = [
  {
    id: 'user',
    title: 'My GitHub account',
    detail: 'The one you are signed in to on GitHub.',
  },
  {
    id: 'organization',
    title: 'A GitHub organization',
    detail: 'One you own on GitHub.',
  },
] as const;

/** Why the repositories of an App are not shown, for each of its states. */
const UNLISTED: Readonly<Record<string, string>> = {
  'Suspended on GitHub':
    'GitHub suspends this installation: Shipkeep reaches none of its repositories until an owner of the account resumes it there.',
  'GitHub does not answer':
    'GitHub refuses this App, or did not answer. If the App was deleted on GitHub, replace it or remove it here.',
  'Not checked': 'They could not be read.',
  'Not listed': 'Only the first 500 repositories are listed.',
};

type Opened = { readonly appId: number; readonly mode: 'details' | 'replace' | 'remove' };

/**
 * 16 Integrations, Git sources: the organization's GitHub Apps, one for each GitHub account it
 * deploys from (ADR 0042). An owner connects one through GitHub's manifest flow (ADR 0031),
 * replaces or removes it with its name typed, and connects its applications again (#844). Other
 * sources are planned and said so, never shown as sample data.
 */
@Component({
  selector: 'sk-github-section',
  imports: [
    Brand,
    ConfirmByName,
    Count,
    GithubConnections,
    GithubRepositoryList,
    Icon,
    LocalDate,
    NgTemplateOutlet,
    ReactiveFormsModule,
    RouterLink,
    ScrollRegion,
    T,
  ],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4' },
  templateUrl: './github-section.html',
})
export class GithubSection {
  private readonly api = inject(GithubApi);
  private readonly shell = inject(ShellContext);
  private readonly document = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  protected readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  protected readonly places = PLACES;

  readonly organizationId = input.required<string>();
  /** The App to open first, when one was just connected. */
  readonly first = input<number | null>(null);

  protected readonly apps = signal<readonly InstalledGithubApp[]>([]);
  protected readonly loaded = signal(false);
  protected readonly unread = signal(false);
  protected readonly repositories = signal<GithubRepositories | null>(null);
  protected readonly reposUnread = signal(false);
  protected readonly owner = computed(() => this.shell.role() === 'owner');
  protected readonly opened = signal<Opened | null>(null);
  protected readonly adding = signal(false);
  /** The App just removed: it is still on GitHub, where its owner deletes it. */
  protected readonly removed = signal<GithubApp | null>(null);
  /** The applications deployed from a repository; null while they are not all known. */
  private readonly following = signal<readonly RepositoryConnection[] | null>(null);
  private readonly connections = viewChild(GithubConnections);
  protected readonly full = computed(() => this.apps().length >= MAX_APPS);
  protected readonly problem = computed(
    () => REFUSALS[this.runner.problemCode() ?? ''] ?? this.runner.problem(),
  );
  /** On a phone a row is a stack. What only owners may read has no column for the others. */
  protected readonly columns = computed(() =>
    this.owner()
      ? 'sm:grid-cols-[minmax(0,1.7fr)_minmax(0,0.8fr)_minmax(0,0.9fr)_minmax(0,1.1fr)_84px]'
      : 'sm:grid-cols-[minmax(0,1.7fr)_minmax(0,0.8fr)_minmax(0,1.1fr)_84px]',
  );
  protected readonly rows = computed(() =>
    this.apps().map((app) => {
      const ids = new Set(app.installations.map(({ installationId }) => installationId));
      const status = this.stateOf(app);
      return {
        app,
        status,
        installed: ids.size > 0,
        /** Null while GitHub has not answered for it. */
        repositories:
          status.color === GREEN
            ? (this.repositories()?.repositories.filter((one) => ids.has(one.installationId)) ??
              null)
            : null,
        applications:
          this.following()?.filter(({ installationId }) => ids.has(installationId)) ?? null,
      };
    }),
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
        this.apps.set([]);
        this.loaded.set(false);
        this.repositories.set(null);
        this.following.set(null);
        this.removed.set(null);
        this.adding.set(false);
        this.show(null);
        void this.load();
      });
    });
  }

  /** Reads the Apps, then their repositories; a stale answer is dropped. */
  async load(): Promise<void> {
    const revision = ++this.revision;
    const first = !this.loaded();
    try {
      const apps = await this.api.apps(this.organizationId());
      if (revision !== this.revision) return;
      this.apps.set(apps);
      this.loaded.set(true);
      this.unread.set(false);
      const open = apps.find(({ appId }) => appId === this.first()) ?? apps.at(0);
      // One App alone has nothing to compare with: it is shown whole.
      if (first && open && (apps.length === 1 || open.appId === this.first()))
        this.opened.set({ appId: open.appId, mode: 'details' });
      if (apps.length) await this.loadRepositories();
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

  /** A list cut short would name some as if they were all. */
  protected followed(read: { items: readonly RepositoryConnection[]; truncated: boolean }): void {
    this.following.set(read.truncated ? null : read.items);
  }

  protected installUrl(app: GithubApp): string {
    return `${app.url}/installations/new`;
  }

  protected unlisted(state: string): string {
    return UNLISTED[state] ?? 'Reading the repositories…';
  }
  protected names(applications: readonly RepositoryConnection[]): string {
    return applications.map(({ name }) => name).join(', ');
  }

  protected toggle(app: GithubApp): void {
    this.show(this.opened()?.appId === app.appId ? null : { appId: app.appId, mode: 'details' });
  }
  protected show(opened: Opened | null): void {
    this.runner.reset();
    this.form.reset();
    this.adding.set(false);
    this.opened.set(opened);
    // What stops following is read again before anyone confirms: it may have changed elsewhere.
    if (opened && opened.mode !== 'details') {
      this.following.set(null);
      void this.connections()?.tell();
    }
  }
  protected add(): void {
    this.show(null);
    this.adding.set(true);
    this.focus('#github-add-title');
  }
  protected cancel(): void {
    this.show(null);
    this.focus('#github-add');
  }

  /**
   * Asks the control plane for the manifest, then posts it to GitHub, which creates the App and
   * sends the owner back to the integrations' GitHub page. The form is built here because GitHub
   * reads the manifest from a form field, never from a URL.
   */
  protected async create(): Promise<void> {
    const body = this.where();
    if (this.runner.restartRequired()) this.runner.reset();
    const outcome = await this.runner.run(body, () =>
      this.api.startManifest(this.organizationId(), body),
    );
    if (outcome.ok) this.leave(outcome.value);
  }

  /** The same flow as a new App, once its name is confirmed: the App in place stays until then. */
  protected async replace(app: GithubApp, name: string): Promise<void> {
    const where = this.where();
    if (this.runner.restartRequired()) this.runner.reset();
    const outcome = await this.runner.run({ replace: app.appId, ...where }, () =>
      this.api.startReplacement(this.organizationId(), app, name, where),
    );
    if (outcome.ok) this.leave(outcome.value);
  }

  protected async remove(app: GithubApp, name: string): Promise<void> {
    const organizationId = this.organizationId();
    if (this.runner.restartRequired()) this.runner.reset();
    const outcome = await this.runner.run({ remove: app.appId }, () =>
      this.api.remove(organizationId, app, name),
    );
    if (!outcome.ok || organizationId !== this.organizationId()) return;
    this.show(null);
    this.removed.set(app);
    this.apps.update((apps) => apps.filter(({ appId }) => appId !== app.appId));
    this.focus('#github-removed');
    void this.connections()?.load();
    await this.load();
  }

  /** What GitHub last said of an App, or that it said nothing. */
  private stateOf(app: InstalledGithubApp): Status {
    if (!app.installations.length) return { label: 'Not installed yet', color: AMBER };
    if (app.installations.every(({ suspended }) => suspended))
      return { label: 'Suspended on GitHub', color: AMBER };
    if (this.reposUnread()) return { label: 'Not checked', color: GREY };
    const listing = this.repositories();
    if (!listing) return { label: 'Checking…', color: GREY };
    const ids = new Set(app.installations.map(({ installationId }) => installationId));
    if (listing.unreachable.some((id) => ids.has(id)))
      return { label: 'GitHub does not answer', color: AMBER };
    // The list stops at a limit all Apps share: past it, GitHub was not asked about this one.
    if (listing.truncated && !listing.repositories.some((one) => ids.has(one.installationId)))
      return { label: 'Not listed', color: GREY };
    return { label: 'Connected', color: GREEN };
  }

  private where() {
    const { owner, githubOrganization } = this.form.getRawValue();
    return owner === 'organization'
      ? { owner, githubOrganization: githubOrganization.trim() }
      : { owner };
  }

  private focus(selector: string): void {
    afterNextRender(() => this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus(), {
      injector: this.injector,
    });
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
