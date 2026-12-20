import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AccessApi } from '../access/access-api';
import { shortDate } from '../dashboard/format';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { BackupHistory } from './backup-history';
import { BackupScheduleForm } from './backup-schedule-form';
import { ago, backupState, lastBackup, placeOf, planText, SKIPPED } from './backup-view';
import { type Backup, type Database, DatabaseApi } from './database-api';
import { NO_STORAGE, refusalOf } from './database-view';
import { RestorePanel } from './restore-panel';
import { testsView } from './restore-test-view';
import { isRestorable } from './restore-view';

/** How often the list is read again while a backup is under way. */
const UNDERWAY_MS = 3_000;

/** The backups of a database: when they are made, how they stand, and the latest ones (M5.2f). */
@Component({
  selector: 'sk-database-backups',
  imports: [BackupHistory, BackupScheduleForm, Icon, RestorePanel, RouterLink, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4' },
  templateUrl: './database-backups.html',
})
export class DatabaseBackups {
  private readonly api = inject(DatabaseApi);
  private readonly access = inject(AccessApi);
  protected readonly runner = inject(MutationRunner);
  protected readonly i18n = inject(I18n);
  readonly environment = input.required<EnvironmentRef>();
  readonly database = input.required<Database>();
  /** Raised when a backup was asked for elsewhere on the page. */
  readonly revision = input(0);
  /** Something changed that the database's own answer tells: the page reads it again. */
  readonly changed = output();

  protected readonly backups = signal<readonly Backup[] | null>(null);
  protected readonly unread = signal(false);
  protected readonly editing = signal(false);
  protected readonly removing = signal(false);
  protected readonly refusal = signal<string | null>(null);
  protected readonly noStorage = NO_STORAGE;
  protected readonly shortDate = shortDate;
  /** Whether this person may change a schedule and delete a backup, null until it is known. */
  protected readonly administers = signal<boolean | null>(null);

  protected readonly schedule = computed(() => this.database().backup.schedule);
  protected readonly plan = computed(() => {
    const schedule = this.schedule();
    return schedule && planText(schedule.cron);
  });
  protected readonly last = computed(() => lastBackup(this.database().backup));
  protected readonly bucket = computed(() => this.schedule()?.retention === 'bucket');
  protected readonly destination = computed(() => {
    const latest = this.backups()?.at(0)?.destination;
    return latest ? placeOf(latest) : null;
  });
  /** What is wrong with the protection of the data, from the gravest; null when nothing is. */
  protected readonly warning = computed((): (Text & { readonly grave: boolean }) | null => {
    const { level, lastSucceededAt, schedule } = this.database().backup;
    if (level === 'late')
      return lastSucceededAt
        ? {
            t: 'The last good backup is from {age}: two of its due times have passed since. The lines below say why.',
            values: { age: this.i18n.t(...this.age(lastSucceededAt)) },
            grave: true,
          }
        : {
            t: 'This database is not backed up yet, although two due times of its schedule have passed. The lines below say why.',
            grave: true,
          };
    if (!schedule)
      return {
        t:
          level === 'never'
            ? 'This database is not backed up: set a schedule, or losing its server loses its data.'
            : 'Nothing backs this database up regularly: its last backup only gets older.',
        grave: false,
      };
    return null;
  });
  /** How its weekly restore tests stand; nothing without a schedule, which holds them. */
  protected readonly tests = computed(() => {
    const { schedule, restoreTests } = this.database().backup;
    if (!schedule) return null;
    const { age, values, ...view } = testsView(restoreTests, Date.now(), this.database().engine);
    return {
      ...view,
      level: restoreTests.level,
      values: { ...values, ...(age ? { age: this.i18n.t(age.t, age.values) } : {}) },
      clearing: restoreTests.last?.clearing === true,
    };
  });
  protected readonly skipped = computed(() => {
    const skipped = this.schedule()?.skipped;
    return skipped ? { at: skipped.at, why: SKIPPED.get(skipped.reason) ?? null } : null;
  });
  protected readonly restorable = computed(() => (this.backups() ?? []).some(isRestorable));
  private readonly underway = computed(
    () =>
      this.database().backup.underway ||
      (this.backups() ?? []).some((backup) => backupState(backup).underway),
  );
  /** Read again when the database says that one began or ended. */
  private readonly moment = computed(() => {
    const { lastSucceededAt, underway } = this.database().backup;
    return `${lastSucceededAt ?? ''} ${String(underway)}`;
  });
  private readonly databaseId = computed(() => this.database().id);
  #loads = 0;

  constructor() {
    effect(() => {
      const environment = this.environment();
      this.databaseId();
      untracked(() => {
        this.backups.set(null);
        this.administers.set(null);
        this.ask('none');
        void this.access.administers(environment).then((administers) => {
          if (environment === this.environment()) this.administers.set(administers);
        });
      });
    });
    effect(() => {
      this.moment();
      this.revision();
      this.databaseId();
      untracked(() => void this.load());
    });
    effect((onCleanup) => {
      if (!this.underway()) return;
      const timer = setInterval(() => void this.load(), UNDERWAY_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
  }

  async load(): Promise<void> {
    const load = ++this.#loads;
    const before = this.underwayIds();
    try {
      const backups = await this.api.backups(this.environment(), this.databaseId());
      if (load !== this.#loads) return;
      this.backups.set(backups);
      this.unread.set(false);
      // One ended: the age of the last good one, and what may be asked, are the database's to say.
      if (before !== this.underwayIds()) this.changed.emit();
    } catch {
      if (load === this.#loads) this.unread.set(true);
    }
  }

  /** One question at a time; each starts a new attempt. */
  protected ask(question: 'edit' | 'remove' | 'none'): void {
    this.runner.reset();
    this.refusal.set(null);
    this.editing.set(question === 'edit');
    this.removing.set(question === 'remove');
  }

  protected reread(): void {
    this.changed.emit();
    void this.load();
  }

  protected save(body: { cron: string; keep: number; restoreTests: boolean }): Promise<void> {
    const id = this.databaseId();
    return this.change({ schedule: id, ...body }, () =>
      this.api.setBackupSchedule(this.environment(), id, body),
    );
  }

  protected removeSchedule(): Promise<void> {
    const id = this.databaseId();
    return this.change({ unschedule: id }, () =>
      this.api.removeBackupSchedule(this.environment(), id),
    );
  }

  protected async cancel(backup: Backup): Promise<void> {
    this.ask('none');
    await this.change({ cancel: backup.id }, () =>
      this.api.cancelBackup(this.environment(), this.databaseId(), backup.id),
    );
  }

  private async change(body: object, request: () => Promise<unknown>): Promise<void> {
    this.refusal.set(null);
    const outcome = await this.runner.run(body, request);
    if (outcome.ok) {
      this.ask('none');
      this.changed.emit();
    } else {
      const known = refusalOf(this.runner.problemCode());
      if (known) {
        // Nothing changed, and what was typed stays: the next try is a new one.
        this.runner.reset();
        this.refusal.set(known);
      }
    }
    await this.load();
  }

  private underwayIds(): string {
    return (this.backups() ?? [])
      .filter((backup) => backupState(backup).underway)
      .map(({ id }) => id)
      .join();
  }

  private age(at: string): Parameters<I18n['t']> {
    const { t, values } = ago(at);
    return [t, values];
  }
}
