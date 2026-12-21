import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';

import { SessionStore } from '../identity/session-store';
import { accountName } from '../identity/account-name';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { Logo } from '../shell/logo';
import { ShellContext } from '../shell/shell-context';
import { Count, I18n, LANGUAGES, T } from '../ui/i18n';
import { Notice } from '../ui/notice';
import { OrganizationDpaNotice } from '../workspace/organization-dpa-notice';
import { CommandPalette, type PaletteEntry } from './command-palette';
import { PaletteIndex } from './palette-index';
import { type Crumb, PageCrumbs, RouteCrumbs } from './page-crumbs';
import { VIEW_PATHS } from './views';

interface NavEntry {
  readonly view: string;
  readonly label: string;
  readonly icon: IconName;
  readonly count?: () => number | null;
  readonly alert?: boolean;
}

const initials = (text: string) =>
  text
    .split(/[\s._@-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.at(0)?.toUpperCase() ?? '')
    .join('');

/** The dashboard frame from the design: sidebar, top bar and the current page. */
@Component({
  selector: 'sk-dashboard-layout',
  imports: [CommandPalette, Count, Icon, Logo, OrganizationDpaNotice, RouterLink, RouterOutlet, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './dashboard-layout.html',
  host: { '(document:keydown)': 'shortcut($event)' },
})
export class DashboardLayout {
  protected readonly shell = inject(ShellContext);
  protected readonly session = inject(SessionStore);
  protected readonly i18n = inject(I18n);
  protected readonly notice = inject(Notice);
  protected readonly languages = LANGUAGES;
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly crumbs = inject(PageCrumbs);
  private readonly routeCrumbs = inject(RouteCrumbs);
  private readonly document = inject(DOCUMENT);
  protected readonly menuOpen = signal(false);
  protected readonly orgMenuOpen = signal(false);
  protected readonly paletteOpen = signal(false);
  private readonly index = inject(PaletteIndex);
  /** Environments, applications, servers and members, read when the palette opens (#271). */
  private readonly resources = signal<readonly PaletteEntry[]>([]);
  protected readonly searching = signal(false);
  #searches = 0;
  private readonly navigation = toSignal(
    this.router.events.pipe(filter((event) => event instanceof NavigationEnd)),
  );

  protected readonly platform: readonly NavEntry[] = [
    { view: 'overview', label: 'Overview', icon: 'layout-dashboard' },
    { view: 'app', label: 'Applications', icon: 'apps' },
    {
      view: 'servers',
      label: 'Servers',
      icon: 'server-2',
      count: () => this.shell.nodes()?.length ?? null,
    },
    { view: 'data', label: 'Databases', icon: 'database' },
    { view: 'audit', label: 'Audit log', icon: 'file-certificate' },
    { view: 'access', label: 'Members & access', icon: 'users', count: () => this.shell.members() },
  ];
  protected readonly manage: readonly NavEntry[] = [
    { view: 'projects', label: 'Projects', icon: 'folders' },
    { view: 'org', label: 'Organization', icon: 'building' },
    { view: 'integrations', label: 'Integrations', icon: 'plug' },
    { view: 'onboarding', label: 'First start', icon: 'flag' },
  ];
  /**
   * An organization without a server or a project is new to Shipkeep: First start comes first in
   * the menu until both exist, then goes back to Manage. Only that organization's own lists, read
   * without error, decide it.
   */
  protected readonly starting = computed(() => {
    const id = this.shell.organizationId();
    return id !== null && this.shell.newIn(id) === true;
  });
  protected readonly platformEntries = computed(() =>
    this.starting()
      ? [...this.manage.filter((entry) => entry.view === 'onboarding'), ...this.platform]
      : this.platform,
  );
  protected readonly manageEntries = computed(() =>
    this.starting() ? this.manage.filter((entry) => entry.view !== 'onboarding') : this.manage,
  );
  /** Planned, and said so: each page tells in words what it will do. */
  protected readonly soon: readonly NavEntry[] = [
    { view: 'obs', label: 'Observability', icon: 'activity' },
    { view: 'previews', label: 'Previews', icon: 'git-pull-request' },
    { view: 'sharedvars', label: 'Shared variables', icon: 'variable' },
    { view: 'notifs', label: 'Notifications', icon: 'bell' },
  ];

  protected readonly organizationId = computed(() => this.shell.organizationId() ?? '');
  protected readonly orgInitials = computed(() => initials(this.shell.organization()?.name ?? ''));
  protected readonly userName = computed(() => {
    const profile = this.session.profile();
    return profile ? accountName(profile) : '';
  });
  protected readonly userInitials = computed(() => initials(this.userName()));
  protected readonly roleLabel = computed(() => {
    const role = this.shell.role();
    return role ? { owner: 'Owner', admin: 'Admin', member: 'Member' }[role] : null;
  });
  protected readonly trail = computed<readonly Crumb[]>(() => {
    const name = this.shell.organization()?.name;
    return [
      ...(name ? [{ label: name, raw: true, link: ['/orgs', this.organizationId()] }] : []),
      ...this.crumbs.trail(),
    ];
  });
  protected readonly paletteEntries = computed<readonly PaletteEntry[]>(() => {
    const id = this.organizationId();
    return [
      ...[...this.platform, ...this.manage].map((entry) => ({
        label: entry.label,
        icon: entry.icon,
        link: this.link(entry.view),
      })),
      ...this.shell.projects().map((project) => ({
        label: project.name,
        raw: true,
        icon: 'folder' as const,
        link: ['/orgs', id, 'projects', project.id],
      })),
      { label: 'Profile', icon: 'user' as const, link: this.link('profile') },
      ...this.resources(),
    ];
  });

  constructor() {
    // Each opening reads what the account may see now; a closed palette keeps nothing.
    effect(() => {
      const open = this.paletteOpen();
      const organizationId = this.organizationId();
      const search = ++this.#searches;
      untracked(() => {
        this.resources.set([]);
        this.searching.set(open && !!organizationId);
      });
      if (!open || !organizationId) return;
      void this.index.load(organizationId).then((entries) => {
        if (search !== this.#searches) return;
        this.resources.set(entries);
        this.searching.set(false);
      });
    });
    // Every navigation refreshes the frame, so a project created a moment ago appears at once.
    effect(() => {
      this.shell.url();
      this.session.profile();
      void this.shell.refresh();
    });
    effect(() => {
      this.navigation();
      this.menuOpen.set(false);
      this.orgMenuOpen.set(false);
    });
    // The route's own crumbs, set before each page is created (RouteCrumbs).
    this.routeCrumbs.apply(this.route.snapshot);
    const watch = this.routeCrumbs.watch(this.router.events);
    inject(DestroyRef).onDestroy(() => {
      watch.unsubscribe();
    });
  }

  protected count(entry: NavEntry): number | null {
    return entry.count ? entry.count() : null;
  }

  protected link(view: string): string[] {
    return ['/orgs', this.organizationId(), ...(VIEW_PATHS[view] ?? [])];
  }

  protected isActive(view: string): boolean {
    const base = `/orgs/${this.organizationId()}`;
    const path = this.shell.url().split(/[?#]/).at(0) ?? '';
    const target = [base, ...(VIEW_PATHS[view] ?? [])].join('/');
    return view === 'overview' ? path === base : path === target || path.startsWith(`${target}/`);
  }

  protected shortcut(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      this.paletteOpen.update((open) => !open);
    } else if (event.key === 'Escape') {
      this.menuOpen.set(false);
      this.orgMenuOpen.set(false);
    }
  }

  protected skipToContent(event: Event): void {
    event.preventDefault();
    const main = this.document.getElementById('main-content');
    main?.focus();
    main?.scrollIntoView();
  }
}
