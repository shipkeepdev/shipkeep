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
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { map } from 'rxjs';

import { PageCrumbs } from '../dashboard/page-crumbs';
import { type Application, DeliveryApi } from '../delivery/delivery-api';
import { LiveEvents } from '../delivery/live-events';
import { LogsPanel } from '../delivery/logs-panel';
import { volumeUse } from '../delivery/volume-view';
import { IdentityRequestError } from '../identity/identity-api';
import { MutationRunner } from '../identity/mutation-runner';
import { PRIVATE_CLIPBOARD } from '../identity/private-clipboard';
import { Icon } from '../shell/icon';
import { type IconName } from '../shell/icons';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { I18n, LocalDate, T } from '../ui/i18n';

import { type Database, type DatabaseAction, DatabaseApi } from './database-api';
import { DatabaseMetricsPanel } from './database-metrics';
import {
  configLines,
  connectionUrl,
  databaseState,
  databaseWarning,
  ENGINE_DATABASE,
  engineOf,
  failureParts,
  linkedApplications,
  LOGIN,
} from './database-view';

type SectionKey = 'general' | 'connection' | 'storage' | 'limits' | 'logs' | 'metrics' | 'danger';
interface Section {
  readonly k: SectionKey;
  readonly label: string;
  readonly icon: IconName;
  readonly head?: string;
}
/**
 * The sections of the design that exist. Backups and importing a dump come before Storage, under
 * Data (M5.2f, M5.3).
 */
const SECTIONS: readonly Section[] = [
  { k: 'general', label: 'General', icon: 'adjustments', head: 'Database' },
  { k: 'connection', label: 'Connection', icon: 'plug' },
  { k: 'storage', label: 'Storage', icon: 'device-sd-card', head: 'Data' },
  { k: 'limits', label: 'Limits', icon: 'cpu', head: 'Run' },
  { k: 'logs', label: 'Logs', icon: 'file-text' },
  { k: 'metrics', label: 'Metrics', icon: 'chart-bar' },
  { k: 'danger', label: 'Danger zone', icon: 'alert-triangle', head: 'Operations' },
];

/** Why an operation was refused, in words, by problem code (SPEC 5.4). */
const REFUSALS: Readonly<Record<string, string>> = {
  database_busy: 'Another operation of this database is under way. Try again once it has ended.',
  database_running: 'This database already runs.',
  database_stopped: 'This database is stopped.',
  database_failed: 'The last operation of this database failed: start it.',
  database_server_removed:
    'The server that holds the data of this database was removed, so it cannot run.',
  agent_upgrade_required:
    'The agent of its server is too old to run databases. Upgrade it on the Servers page, then try again.',
};

/** How often the page reads the database again: soon while an operation is under way. */
const UNDERWAY_MS = 3_000;
const IDLE_MS = 30_000;

interface Field {
  readonly label: string;
  readonly hint?: string;
  readonly value: string;
  readonly tag?: string;
}

/** 13 Database: one managed database (ADR 0038). */
@Component({
  selector: 'sk-database-page',
  imports: [Brand, DatabaseMetricsPanel, Icon, LocalDate, LogsPanel, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './database-page.html',
})
export class DatabasePage {
  private readonly api = inject(DatabaseApi);
  private readonly delivery = inject(DeliveryApi);
  private readonly liveEvents = inject(LiveEvents);
  private readonly crumbs = inject(PageCrumbs);
  private readonly write = inject(PRIVATE_CLIPBOARD);
  protected readonly i18n = inject(I18n);
  protected readonly shell = inject(ShellContext);
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly projectId = input.required<string>();
  readonly environmentId = input.required<string>();
  readonly databaseId = input.required<string>();
  protected readonly environment = computed(() => ({
    organizationId: this.organizationId(),
    projectId: this.projectId(),
    environmentId: this.environmentId(),
  }));
  protected readonly sections = SECTIONS;
  protected readonly columns =
    'sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1.3fr)_minmax(0,1fr)] max-sm:grid-cols-1 max-sm:gap-1.5';
  private readonly wanted = toSignal(
    inject(ActivatedRoute).queryParamMap.pipe(map((params) => params.get('section'))),
  );
  protected readonly section = computed(
    () => SECTIONS.find(({ k }) => k === this.wanted()) ?? SECTIONS[0],
  );
  protected readonly loading = signal<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  protected readonly database = signal<Database | null>(null);
  private readonly applications = signal<readonly Application[] | null>(null);
  /** Null until they are read; a failed read is tried again with the database's next one. */
  private readonly environmentName = signal<string | null>(null);
  protected readonly projectName = computed(
    () => this.shell.projects().find(({ id }) => id === this.projectId())?.name ?? '…',
  );
  protected readonly state = computed(() => {
    const database = this.database();
    return database && databaseState(database);
  });
  protected readonly engine = computed(() => {
    const database = this.database();
    return database && engineOf(database);
  });
  protected readonly warning = computed(() => {
    const database = this.database();
    return database && databaseWarning(database);
  });
  protected readonly use = computed(() => {
    const database = this.database();
    return database && volumeUse({ ...database.volume, sizeBytes: database.diskBytes });
  });
  /** "PostgreSQL 18 · Client Lumen · production · srv-par-1 · volume data 4.6 GiB", as designed. */
  protected readonly sub = computed(() => {
    const database = this.database();
    const used = database?.volume.usedBytes;
    if (!database) return '';
    const volume = [database.volume.name, typeof used === 'number' ? this.i18n.size(used) : ''];
    return [
      engineOf(database).title,
      this.projectName(),
      this.environmentName() ?? '…',
      database.server.name,
      this.i18n.t('volume {name}', { name: volume.join(' ').trim() }),
    ].join(' · ');
  });
  protected readonly failure = computed(() => {
    const failure = this.database()?.failure;
    if (!failure) return null;
    const parts = failureParts(failure).map((part) => this.i18n.t(part));
    const text = parts.join(this.i18n.language() === 'fr' ? ' : ' : ': ');
    return text.endsWith('.') ? text : `${text}.`;
  });
  protected readonly linked = computed(() => {
    const [database, applications] = [this.database(), this.applications()];
    return database && applications ? linkedApplications(database.name, applications) : null;
  });
  protected readonly fields = computed((): readonly Field[] => {
    const database = this.database();
    if (!database) return [];
    const { cpuMillis, memoryBytes, diskBytes } = database;
    switch (this.section().k) {
      case 'general':
        return [
          { label: 'Name', value: database.name },
          { label: 'Image', value: database.image.replace(/@.*$/, '') },
          { label: 'Database', value: ENGINE_DATABASE },
          { label: 'User', value: LOGIN },
          {
            label: 'Password',
            hint: 'Never shown: each application that refers to this database receives it.',
            value: '••••••••••',
            tag: 'secret',
          },
        ];
      case 'connection':
        return [
          { label: 'Internal URL', value: connectionUrl(database) },
          { label: 'Address', value: database.address },
          { label: 'Port', value: String(database.port) },
          {
            label: 'Public access',
            hint: 'No port is open on the internet',
            value: this.i18n.t('closed'),
          },
        ];
      case 'limits':
        return [
          { label: 'CPU', value: this.cores(cpuMillis) },
          { label: 'Memory', value: this.i18n.size(memoryBytes) },
          { label: 'Disk', hint: 'What its server keeps for it', value: this.i18n.size(diskBytes) },
        ];
      default:
        return [];
    }
  });
  protected readonly lines = computed(() => {
    const database = this.database();
    return database ? configLines(database) : '';
  });
  protected readonly copied = signal<string | null>(null);
  protected readonly refusal = signal<string | null>(null);
  /** Stopping cuts the applications: it is asked once more, in place. */
  protected readonly stopping = signal(false);
  #revision = 0;

  constructor() {
    effect((onCleanup) => {
      const environment = this.environment();
      this.databaseId();
      untracked(() => {
        this.database.set(null);
        this.applications.set(null);
        this.environmentName.set(null);
        this.loading.set('loading');
        this.refusal.set(null);
        this.stopping.set(false);
        this.runner.reset();
        void this.refresh();
        void this.around();
      });
      // A change of the environment that names no application may be this database's.
      const events = this.liveEvents.connect(
        environment,
        (applicationId) => void (applicationId === undefined ? this.refresh() : this.around()),
        () => void this.refresh(),
      );
      onCleanup(() => {
        events?.close();
      });
    });
    effect((onCleanup) => {
      const timer = setInterval(
        () => {
          void this.refresh();
          if (this.environmentName() === null || this.applications() === null) void this.around();
        },
        this.state()?.underway ? UNDERWAY_MS : IDLE_MS,
      );
      onCleanup(() => {
        clearInterval(timer);
      });
    });
    effect(() => {
      const database = this.database();
      if (!database) return;
      const project = ['/orgs', this.organizationId(), 'projects', this.projectId()];
      const trail = [
        { label: this.projectName(), raw: true, link: project },
        {
          label: this.environmentName() ?? '…',
          raw: true,
          link: [...project, 'environments', this.environmentId()],
        },
        { label: database.name, raw: true },
      ];
      untracked(() => {
        this.crumbs.set(trail);
      });
    });
  }

  protected can(action: DatabaseAction): boolean {
    return this.state()?.actions.includes(action) ?? false;
  }

  protected async operate(action: DatabaseAction): Promise<void> {
    const id = this.databaseId();
    this.refusal.set(null);
    const outcome = await this.runner.run({ id, action }, () =>
      this.api.operate(this.environment(), id, action),
    );
    this.stopping.set(false);
    if (outcome.ok) {
      if (id === this.databaseId()) this.database.set(outcome.value);
      return;
    }
    const known = REFUSALS[this.runner.problemCode() ?? ''] as string | undefined;
    if (known) {
      this.refusal.set(known);
      // Nothing happened, and the page now shows why: the next try is a new one.
      this.runner.reset();
    }
    await this.refresh();
  }

  protected async copy(): Promise<void> {
    try {
      await this.write(this.lines());
      this.copied.set('Copied.');
    } catch {
      this.copied.set('Could not copy. Select the text and copy it manually.');
    }
  }

  protected async refresh(): Promise<void> {
    const revision = ++this.#revision;
    try {
      const database = await this.api.database(this.environment(), this.databaseId());
      if (revision !== this.#revision) return;
      this.database.set(database);
      this.loading.set('ready');
    } catch (error: unknown) {
      if (revision !== this.#revision) return;
      if (error instanceof IdentityRequestError && error.status === 404)
        this.loading.set('missing');
      else if (this.loading() !== 'ready') this.loading.set('failed');
    }
  }

  /** What is around the database: its environment's name and the applications that use it. */
  private async around(): Promise<void> {
    const environment = this.environment();
    const { organizationId, projectId, environmentId } = environment;
    const [applications, named] = await Promise.all([
      this.delivery.applications(environment).catch(() => null),
      this.api.environment(organizationId, projectId, environmentId).catch(() => null),
    ]);
    if (environment !== this.environment()) return;
    if (applications) this.applications.set(applications);
    if (named) this.environmentName.set(named.name);
  }

  private cores(cpuMillis: number): string {
    const value = (cpuMillis / 1000).toLocaleString(
      this.i18n.language() === 'fr' ? 'fr-FR' : 'en-US',
      { maximumFractionDigits: 3 },
    );
    return this.i18n.t(cpuMillis <= 1000 ? '{n} core' : '{n} cores', { n: value });
  }
}
