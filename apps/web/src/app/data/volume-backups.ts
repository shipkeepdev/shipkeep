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
import { type EnvironmentRef, type EnvironmentVolume } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { I18n, T } from '../ui/i18n';

import { BackupHistory } from './backup-history';
import { ago, backupState, lastBackup, placeOf, planText, SKIPPED } from './backup-view';
import { NO_STORAGE } from './database-view';
import { type VolumeBackup, VolumeApi } from './volume-api';
import { type DeclaredVolume, volumeRefusalOf } from './volume-backup-view';
import { type RestoredApplication, VolumeRestore } from './volume-restore';

/** How often the list is read again while a backup is under way. */
const UNDERWAY_MS = 3_000;

/**
 * The backups of a volume of an application (ADR 0038, section 6): when its configuration makes
 * them, one made now, the latest ones, and the restore of one.
 */
@Component({
  selector: 'sk-volume-backups',
  imports: [BackupHistory, Icon, RouterLink, T, VolumeRestore],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4' },
  template: `
    @if (warning(); as w) {
      <div
        class="flex-wrap items-center"
        [class]="w.grave ? 'alert' : 'note note-warn'"
        [attr.role]="w.grave ? 'alert' : 'status'"
      >
        <span class="min-w-[200px] flex-1">{{ w.t | t: w.values }}</span>
      </div>
    }
    @if (skipped(); as s) {
      <div class="note note-warn" role="status">
        <sk-icon name="alert-triangle" class="text-amber" />
        <span class="min-w-0 flex-1"
          >{{ 'The backup due on {at} was not made.' | t: { at: shortDate(s.at) } }}
          @if (s.why) {
            {{ s.why | t }}
          }
        </span>
      </div>
    }
    <section class="card flex flex-col gap-4 p-5" aria-labelledby="volume-backups-title">
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <h3 id="volume-backups-title" class="text-[14px] font-medium">
          {{ 'Backups of {name} · 14 days' | t: { name: volume().name } }}
        </h3>
        @if (!last().dim) {
          <span class="text-[12px] text-mute2"
            >{{ 'Last good one:' | t }}
            <span [style.color]="last().color">{{ last().t | t: last().values }}</span></span
          >
        }
      </div>
      <dl class="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[12.5px]">
        <dt class="text-mute2">{{ 'Schedule' | t }}</dt>
        <dd class="m-0 text-fg2">
          @if (plan(); as p) {
            {{ p.t | t: p.values }} · {{ '{n} kept' | t: { n: schedule()?.keep ?? 0 } }} ·
            {{ 'next one {at}, your time' | t: { at: shortDate(schedule()?.nextRunAt ?? '') } }}
          } @else {
            {{ (declared()?.backup ? 'from the next deployment on' : 'no schedule') | t }}
          }
          <span class="block text-[12px] text-dim">
            {{ 'Set in shipkeep.yml, under backup: of this volume.' | t }}
            <a
              class="text-fg3 underline underline-offset-2"
              [routerLink]="[]"
              [queryParams]="{ tab: 'config', section: 'yml' }"
              >{{ 'Edit shipkeep.yml' | t }}</a
            >
          </span>
        </dd>
        @if (destination(); as d) {
          <dt class="text-mute2">{{ 'Destination' | t }}</dt>
          <dd class="m-0 truncate font-mono text-[12px] text-fg2">{{ d.bucket }}</dd>
        }
      </dl>
      @if (refusal() ?? runner.problem(); as problem) {
        <div class="alert flex-wrap items-center" role="alert">
          <span class="min-w-[200px] flex-1 max-sm:basis-full">{{ problem | t }}</span>
          @if (problem === noStorage) {
            <a
              class="btn btn-xs"
              [routerLink]="['/orgs', environment().organizationId, 'integrations']"
              >{{ 'Integrations' | t }}</a
            >
          }
        </div>
      }
      <div class="flex flex-wrap items-center gap-x-4 gap-y-2.5">
        <button
          type="button"
          class="btn btn-sm"
          [disabled]="busy() || underway() || volume().serverRemoved"
          (click)="backUp()"
        >
          <sk-icon name="database-export" />{{
            (underway() ? 'Being backed up' : 'Back up now') | t
          }}
        </button>
        <div class="flex items-start gap-2.5">
          <input
            id="volume-backup-pause"
            type="checkbox"
            class="check"
            [checked]="pause()"
            (change)="pausing.set($any($event.target).checked)"
          />
          <label for="volume-backup-pause" class="check-label">{{
            'Pause the app while its files are read, 15 minutes at most' | t
          }}</label>
        </div>
      </div>
      @if (unread()) {
        <div class="alert flex-wrap items-center justify-between" role="alert">
          <span>{{ 'The backups could not be read.' | t }}</span>
          <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
        </div>
      }
      @if (backups(); as list) {
        <sk-backup-history
          [backups]="list"
          [cancellable]="true"
          [restorePanel]="restore"
          [removableIn]="administers() ? environment() : null"
          [busy]="runner.busy()"
          (cancelled)="cancel($event)"
          (removed)="reread()"
        />
        <ng-template #restore let-backup let-close="close">
          <sk-volume-restore
            [environment]="environment()"
            [application]="application()"
            [volumes]="volumes()"
            [backup]="backup"
            (asked)="changed.emit()"
            (closed)="close()"
          />
        </ng-template>
      } @else if (!unread()) {
        <p role="status" class="text-[12.5px] text-mute2">{{ 'Loading…' | t }}</p>
      }
    </section>
  `,
})
export class VolumeBackups {
  private readonly api = inject(VolumeApi);
  private readonly access = inject(AccessApi);
  private readonly i18n = inject(I18n);
  protected readonly runner = inject(MutationRunner);
  readonly environment = input.required<EnvironmentRef>();
  readonly application = input.required<RestoredApplication>();
  readonly volume = input.required<EnvironmentVolume>();
  /** What the configuration says of it. */
  readonly declared = input<DeclaredVolume | null>(null);
  /** All those of the application: a restore on another server takes each. */
  readonly volumes = input.required<readonly EnvironmentVolume[]>();
  /** The list of volumes says something else now: whoever gave it reads it again. */
  readonly changed = output();

  protected readonly backups = signal<readonly VolumeBackup[] | null>(null);
  protected readonly unread = signal(false);
  protected readonly refusal = signal<string | null>(null);
  protected readonly administers = signal<boolean | null>(null);
  protected readonly noStorage = NO_STORAGE;
  protected readonly shortDate = shortDate;
  /** Null until someone says otherwise: then as the configuration does. */
  protected readonly pausing = signal<boolean | null>(null);
  protected readonly pause = computed(
    () => this.pausing() ?? this.declared()?.backup?.pause ?? false,
  );
  protected readonly schedule = computed(() => this.volume().backup?.schedule ?? null);
  protected readonly plan = computed(() => {
    const schedule = this.schedule();
    return schedule && planText(schedule.cron);
  });
  protected readonly last = computed(() =>
    lastBackup(this.volume().backup ?? { level: 'never', lastSucceededAt: null }),
  );
  protected readonly destination = computed(() => {
    const latest = this.backups()?.at(0)?.destination;
    return latest ? placeOf(latest) : null;
  });
  protected readonly warning = computed((): (Text & { readonly grave: boolean }) | null => {
    const backup = this.volume().backup;
    if (backup?.level === 'late') {
      const age = backup.lastSucceededAt === null ? null : ago(backup.lastSucceededAt);
      return age
        ? {
            t: 'The last good backup is from {age}: two of its due times have passed since. The lines below say why.',
            values: { age: this.i18n.t(age.t, age.values) },
            grave: true,
          }
        : {
            t: 'This volume is not backed up yet, although two due times of its schedule have passed. The lines below say why.',
            grave: true,
          };
    }
    if (backup?.schedule || this.declared()?.backup) return null;
    return {
      t: backup?.lastSucceededAt
        ? 'Nothing backs this volume up regularly: its last backup only gets older.'
        : 'This volume is not backed up: give it a backup: in shipkeep.yml, or losing its server loses its files.',
      grave: false,
    };
  });
  protected readonly skipped = computed(() => {
    const skipped = this.schedule()?.skipped;
    return skipped ? { at: skipped.at, why: SKIPPED.get(skipped.reason) ?? null } : null;
  });
  protected readonly underway = computed(
    () =>
      this.volume().backup?.underway === true ||
      (this.backups() ?? []).some((backup) => backupState(backup).underway),
  );
  protected readonly busy = computed(() => this.runner.busy() || !!this.runner.cooldown());
  private readonly id = computed(() => this.volume().id);
  /** Read again when the volume says that one began or ended. */
  private readonly moment = computed(() => {
    const backup = this.volume().backup;
    return `${this.id()} ${backup?.lastSucceededAt ?? ''} ${String(backup?.underway)}`;
  });
  #loads = 0;

  constructor() {
    effect(() => {
      const environment = this.environment();
      untracked(() => {
        void this.access.administers(environment).then((administers) => {
          if (environment === this.environment()) this.administers.set(administers);
        });
      });
    });
    effect(() => {
      this.id();
      untracked(() => {
        this.backups.set(null);
        this.pausing.set(null);
        this.refusal.set(null);
        this.runner.reset();
      });
    });
    effect(() => {
      this.moment();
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

  protected async load(): Promise<void> {
    const load = ++this.#loads;
    const before = this.going();
    try {
      const backups = await this.api.backups(this.environment(), this.id());
      if (load !== this.#loads) return;
      this.backups.set(backups);
      this.unread.set(false);
      // One ended: the age of the last good one is the volume's to say.
      if (before !== this.going()) this.changed.emit();
    } catch {
      if (load === this.#loads) this.unread.set(true);
    }
  }

  protected reread(): void {
    this.changed.emit();
    void this.load();
  }

  protected backUp(): Promise<void> {
    const [id, pause] = [this.id(), this.pause()];
    return this.change({ backUp: id, pause }, () => this.api.backUp(this.environment(), id, pause));
  }

  protected cancel({ id }: VolumeBackup): Promise<void> {
    return this.change({ cancel: id }, () => this.api.cancel(this.environment(), this.id(), id));
  }

  private async change(body: object, request: () => Promise<void>): Promise<void> {
    this.refusal.set(null);
    const outcome = await this.runner.run(body, request);
    if (!outcome.ok) {
      const known = volumeRefusalOf(this.runner.problemCode());
      if (known) {
        // Nothing changed: the next try is a new one.
        this.runner.reset();
        this.refusal.set(known);
      }
    }
    this.reread();
  }

  private going(): string {
    return (this.backups() ?? [])
      .filter((backup) => backupState(backup).underway)
      .map(({ id }) => id)
      .join();
  }
}
