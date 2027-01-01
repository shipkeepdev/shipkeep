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
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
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
import { PulseTrace } from '../ui/pulse';

import {
  type Database,
  type DatabaseAction,
  DatabaseApi,
  type DatabaseOperation,
} from './database-api';
import { DatabaseBackups } from './database-backups';
import { DatabaseDanger } from './database-danger';
import { DatabaseMetricsPanel } from './database-metrics';
import { DatabasePassword } from './database-password';
import { DatabaseResize } from './database-resize';
import {
  configLines,
  connectionUrl,
  coresText,
  databaseState,
  databaseWarning,
  engineDatabase,
  engineOf,
  failureSentences,
  linkedApplications,
  LOGIN,
  newerVersion,
  NO_STORAGE,
  refusalOf,
  rotationView,
} from './database-view';
import { formerServers, goesOn, isUnrestored, restoreNotice, SERVES } from './restore-view';

type SectionKey =
  'general' | 'connection' | 'backups' | 'storage' | 'limits' | 'logs' | 'metrics' | 'danger';
interface Section {
  readonly k: SectionKey;
  readonly label: string;
  readonly icon: IconName;
  readonly head?: string;
}
/** The sections of the design that exist. Importing a dump comes after Backups (M5.3). */
const SECTIONS: readonly Section[] = [
  { k: 'general', label: 'General', icon: 'adjustments', head: 'Database' },
  { k: 'connection', label: 'Connection', icon: 'plug' },
  { k: 'backups', label: 'Backups', icon: 'database-export', head: 'Data' },
  { k: 'storage', label: 'Storage', icon: 'device-sd-card' },
  { k: 'limits', label: 'Limits', icon: 'cpu', head: 'Run' },
  { k: 'logs', label: 'Logs', icon: 'file-text' },
  { k: 'metrics', label: 'Metrics', icon: 'chart-bar' },
  { k: 'danger', label: 'Danger zone', icon: 'alert-triangle', head: 'Operations' },
];

/** How often the page reads the database again: soon while an operation is under way. */
const UNDERWAY_MS = 3_000;
const IDLE_MS = 30_000;

interface Field {
  readonly label: string;
  readonly hint?: string;
  readonly value: string;
  readonly tag?: string;
  readonly action?: 'rotate';
  /** Never cut, however long. */
  readonly whole?: true;
}

/** 13 Database: one managed database (ADR 0038). */
@Component({
  selector: 'sk-database-page',
  imports: [
    Brand,
    DatabaseBackups,
    DatabaseDanger,
    DatabaseMetricsPanel,
    DatabasePassword,
    DatabaseResize,
    Icon,
    LocalDate,
    LogsPanel,
    RouterLink,
    T,
    PulseTrace,
  ],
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
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly wanted = toSignal(
    this.route.queryParamMap.pipe(map((params) => params.get('section'))),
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
    return failure ? { text: this.sentences(failure), kept: failureSentences(failure).kept } : null;
  });
  /** Something goes on: it is read again soon. */
  private readonly soon = computed(() => {
    const database = this.database();
    return database !== null && (this.state()?.underway === true || goesOn(database));
  });
  /** It was created from a backup that it does not hold yet. */
  protected readonly unrestored = computed(() => {
    const database = this.database();
    return database !== null && isUnrestored(database);
  });
  protected readonly restoring = computed(() => {
    const database = this.database();
    return database && restoreNotice(database);
  });
  /** Restored data serves in place of other data, which is kept. */
  protected readonly replaced = computed(() => {
    const restore = this.database()?.restore;
    return restore?.inPlace === true && SERVES.has(restore.state);
  });
  protected readonly former = computed(() => {
    const database = this.database();
    return database && formerServers(database);
  });
  /**
   * What did not hold while the database still runs: an update or a change of size undone, a
   * password not wholly changed. Not beside a failure, which would contradict them.
   */
  protected readonly undone = computed(() => {
    const database = this.database();
    const why = database?.state === 'failed' ? null : database?.updateFailure;
    return why ? this.sentences(why) : null;
  });
  protected readonly notResized = computed(() => {
    const database = this.database();
    const why = database?.state === 'failed' ? null : database?.resizeFailure;
    return why ? this.sentences(why) : null;
  });
  protected readonly rotation = computed(() => {
    const database = this.database();
    if (!database?.rotationFailure || database.state === 'failed') return null;
    const { rotationProblem, rotationFailure } = database;
    const view = rotationProblem && rotationView(rotationProblem);
    return view
      ? {
          ...view,
          text: this.i18n.t(view.text),
          detail: view.detail && this.sentences(view.detail),
        }
      : { text: rotationFailure, detail: null, applications: [], next: 'retry' as const };
  });
  /** An ordinary change of password is under way: after a leak, one that cuts takes its place. */
  protected readonly canCut = computed(() => {
    const database = this.database();
    return database?.state === 'rotating' && !database.rotationImmediate;
  });
  protected readonly newer = computed(() => {
    const database = this.database();
    return database && this.can('update') ? newerVersion(database) : null;
  });
  protected readonly linked = computed(() => {
    const [database, applications] = [this.database(), this.applications()];
    return database && applications ? linkedApplications(database.name, applications) : null;
  });
  protected readonly fields = computed((): readonly Field[] => {
    const database = this.database();
    if (!database) return [];
    const { cpuMillis, memoryBytes, dataMemoryBytes, diskBytes } = database;
    switch (this.section().k) {
      case 'general':
        return [
          { label: 'Name', value: database.name },
          { label: 'Image', value: database.image.replace(/@.*$/, '') },
          { label: 'Database', value: engineDatabase(database.engine) },
          { label: 'User', value: LOGIN },
          {
            label: 'Password',
            hint: 'Never shown: each application that refers to this database receives it.',
            value: '••••••••••',
            tag: 'secret',
            action: 'rotate',
          },
        ];
      case 'connection':
        return [
          // Its end matters, such as what the drivers of MongoDB must be told.
          { label: 'Internal URL', value: connectionUrl(database), whole: true },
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
          { label: 'CPU', value: coresText(this.i18n, cpuMillis) },
          { label: 'Memory', value: this.i18n.size(memoryBytes) },
          ...(dataMemoryBytes === null
            ? []
            : [
                {
                  label: 'Room for data',
                  hint: 'Its data stays in memory. Once this is full, it refuses writes and still reads.',
                  value: this.i18n.size(dataMemoryBytes),
                },
              ]),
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
  /** Updating cuts the applications for a moment: it is asked once more, in place. */
  protected readonly updating = signal(false);
  /** The choice of how to change the password is open. */
  protected readonly changing = signal(false);
  /** The choice of another size is open. */
  protected readonly resizing = signal(false);
  protected readonly noStorage = NO_STORAGE;
  /** How many backups were asked for from here: the section reads its list again. */
  protected readonly backedUp = signal(0);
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
        this.updating.set(false);
        this.changing.set(false);
        this.resizing.set(false);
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
        this.soon() ? UNDERWAY_MS : IDLE_MS,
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

  protected async operate(action: DatabaseOperation): Promise<void> {
    const id = this.databaseId();
    await this.ask(id, { id, action }, () => this.api.operate(this.environment(), id, action));
    this.updating.set(false);
  }

  /** Asks for a backup now, and shows it being made. */
  protected async backUp(): Promise<void> {
    const id = this.databaseId();
    this.refusal.set(null);
    const outcome = await this.runner.run({ backup: id }, () =>
      this.api.backUp(this.environment(), id),
    );
    if (id !== this.databaseId()) return;
    if (outcome.ok) {
      this.backedUp.update((n) => n + 1);
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { section: 'backups' },
      });
    } else this.explain();
    await this.refresh();
  }

  /** Goes on with a change of password that left the old one alive: no other one is made. */
  protected async finishRotation(): Promise<void> {
    const id = this.databaseId();
    await this.ask(id, { id, finish: true }, () =>
      this.api.rotatePassword(this.environment(), id, false),
    );
  }

  /** The password is being changed, or its choice was asked from a box of another section. */
  protected rotated(database: Database): void {
    this.changing.set(false);
    if (database.id === this.databaseId()) this.database.set(database);
  }

  /** Its size is being changed, or is changed already. */
  protected resized(database: Database): void {
    this.resizing.set(false);
    if (database.id === this.databaseId()) this.database.set(database);
  }

  protected chooseSize(): void {
    this.resizing.set(true);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { section: 'limits' } });
  }

  protected choosePassword(): void {
    this.changing.set(true);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { section: 'general' } });
  }

  /** Its data is gone: there is nothing to show here any more. */
  protected leave(): void {
    void this.router.navigate(['/orgs', this.organizationId(), 'databases']);
  }

  private async ask(id: string, body: object, request: () => Promise<Database>): Promise<void> {
    this.refusal.set(null);
    const outcome = await this.runner.run(body, request);
    if (outcome.ok) {
      if (id === this.databaseId()) this.database.set(outcome.value);
      return;
    }
    this.explain();
    await this.refresh();
  }

  private explain(): void {
    const known = refusalOf(this.runner.problemCode());
    if (!known) return;
    this.refusal.set(known);
    // Nothing happened, and the page now shows why: the next try is a new one.
    this.runner.reset();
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
      if (error instanceof IdentityRequestError && error.status === 404) {
        if (this.database()?.state === 'deleting') this.leave();
        else this.loading.set('missing');
      } else if (this.loading() !== 'ready') this.loading.set('failed');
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

  /** A failure of the control plane, each of its parts in the interface's language. */
  protected sentences(failure: string): string {
    const colon = this.i18n.language() === 'fr' ? ' : ' : ': ';
    return failureSentences(failure)
      .sentences.map((parts) => parts.map((part) => this.i18n.t(part)).join(colon))
      .map((text) => (text.endsWith('.') ? text : `${text}.`))
      .join(' ');
  }
}
