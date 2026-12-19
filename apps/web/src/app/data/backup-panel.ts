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
import { RouterLink } from '@angular/router';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { T } from '../ui/i18n';

import { BackupHistory } from './backup-history';
import { planText } from './backup-view';
import { type Backup, type Database, DatabaseApi } from './database-api';

/** The latest lines shown here; the database's own page has the others. */
const LINES = 4;

/**
 * The backups of the database chosen in the list, as designed (ADR 0038, section 6). Restoring one
 * takes the place at its right (M5.3).
 */
@Component({
  selector: 'sk-backup-panel',
  imports: [BackupHistory, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="card flex min-w-0 flex-col gap-4 p-5 lg:max-w-[58.5%]"
      aria-labelledby="backups-title"
    >
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <h2 id="backups-title" class="text-[14px] font-medium">
          {{ 'Backups of {name} · 14 days' | t: { name: database().name } }}
        </h2>
        <span class="text-[12px] text-mute2">
          @if (plan(); as p) {
            {{ p.t | t: p.values }} ·
            {{ '{n} kept' | t: { n: database().backup.schedule?.keep ?? 0 } }}
          } @else {
            {{ 'no schedule' | t }}
          }
        </span>
      </div>
      @if (backups(); as list) {
        <sk-backup-history [backups]="list" [limit]="lines" />
      } @else if (unread()) {
        <div class="alert flex-wrap items-center justify-between" role="alert">
          <span>{{ 'The backups could not be read.' | t }}</span>
          <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
        </div>
      } @else {
        <p role="status" class="text-[12.5px] text-mute2">{{ 'Loading…' | t }}</p>
      }
      <a
        class="btn btn-sm self-start"
        [routerLink]="link()"
        [queryParams]="{ section: 'backups' }"
        >{{ (plan() ? 'Every backup' : 'Set a schedule') | t }}</a
      >
    </section>
  `,
})
export class BackupPanel {
  private readonly api = inject(DatabaseApi);
  readonly environment = input.required<EnvironmentRef>();
  readonly database = input.required<Database>();
  readonly link = input.required<readonly string[]>();
  protected readonly lines = LINES;
  protected readonly backups = signal<readonly Backup[] | null>(null);
  protected readonly unread = signal(false);
  protected readonly plan = computed(() => {
    const { schedule } = this.database().backup;
    return schedule && planText(schedule.cron);
  });
  private readonly id = computed(() => this.database().id);
  /** Read again when the database says that a backup began or ended. */
  private readonly moment = computed(() => {
    const { lastSucceededAt, underway } = this.database().backup;
    return `${this.id()} ${lastSucceededAt ?? ''} ${String(underway)}`;
  });
  #loads = 0;

  constructor() {
    effect(() => {
      this.id();
      untracked(() => {
        this.backups.set(null);
      });
    });
    effect(() => {
      this.moment();
      untracked(() => void this.load());
    });
  }

  protected async load(): Promise<void> {
    const load = ++this.#loads;
    this.unread.set(false);
    const backups = await this.api.backups(this.environment(), this.id()).catch(() => null);
    if (load !== this.#loads) return;
    if (backups) this.backups.set(backups);
    else this.unread.set(this.backups() === null);
  }
}
