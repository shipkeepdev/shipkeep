import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  Injector,
  signal,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AMBER, RED } from '../dashboard/format';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { size } from '../delivery/volume-view';
import { Icon } from '../shell/icon';
import { ShellContext } from '../shell/shell-context';
import { Brand } from '../ui/brand';
import { T } from '../ui/i18n';
import { Collection } from '../workspace/collection';

import { BackupPanel } from './backup-panel';
import { lastBackup } from './backup-view';
import { OrphanBackups } from './orphan-backups';
import { goesOn } from './restore-view';
import { type Database, DatabaseApi } from './database-api';
import { databaseLink, databaseState, engineOf } from './database-view';

interface Row {
  readonly database: Database;
  readonly environment: EnvironmentRef;
  readonly place: string;
  readonly link: readonly string[];
}

interface Answer {
  readonly rows: readonly Row[];
  /** There are more databases than one answer lists. */
  readonly truncated: boolean;
}

/** How often the list is read again while an operation is under way. */
const UNDERWAY_MS = 3_000;

/** 04 Databases: the managed databases of every environment this account reads (ADR 0038). */
@Component({
  selector: 'sk-databases-page',
  imports: [BackupPanel, Brand, Icon, OrphanBackups, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="page">
      <div class="page-head">
        <div>
          <h1 class="page-title">{{ 'Databases' | t }}</h1>
          <div class="page-sub">
            {{ 'Managed databases, with encrypted backups to your own S3 storage.' | t }}
          </div>
        </div>
        <a class="btn btn-primary" [routerLink]="create()"
          ><sk-icon name="plus" />{{ 'New database' | t }}</a
        >
      </div>
      @if (list.problem(); as problem) {
        <div class="alert flex-wrap items-center justify-between" role="alert">
          <span>{{ problem | t }}</span>
          <button type="button" class="btn btn-sm" (click)="refresh()">
            {{ 'Try again' | t }}
          </button>
        </div>
      }
      @if (rows().length) {
        <ul
          class="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,270px),1fr))] gap-3.5 p-0"
          [attr.aria-label]="'Databases' | t"
        >
          @for (r of rows(); track r.database.id) {
            <li
              class="relative flex flex-col gap-3 rounded-[14px] border bg-black p-[18px] transition-[border-color] duration-200 hover:border-[#3A3A42]"
              [class.border-[#1D1D21]]="r !== chosen()"
              [class.border-[#3A3A42]]="r === chosen()"
            >
              <div class="flex items-center justify-between gap-2">
                <!-- The whole card opens the database: its name's link covers it. -->
                <a
                  [routerLink]="r.link"
                  class="truncate font-mono text-[13px] underline decoration-[#3A3A40] underline-offset-[3px] after:absolute after:inset-0 after:rounded-[14px]"
                  >{{ r.database.name }}</a
                >
                <span
                  class="flex shrink-0 items-center gap-1.5 rounded-md bg-sel px-2 py-[3px] text-[11px] text-fg3"
                >
                  @if (r.engine.logo; as logo) {
                    <sk-brand [name]="logo" class="size-3 text-fg3" />
                  }
                  {{ r.engine.title }}
                </span>
              </div>
              <div class="flex justify-between gap-3 text-[12px] text-mute2">
                <span class="truncate">{{ r.place }}</span>
                <span
                  class="shrink-0"
                  [style.color]="r.use.color"
                  [attr.title]="'{used} of {size}' | t: r.use.values"
                  >{{ '{used}' | t: r.use.values }}</span
                >
              </div>
              <div
                class="flex items-center justify-between gap-3 border-t border-line pt-2.5 text-[12px]"
              >
                <span class="flex items-center gap-[7px]" [style.color]="r.state.color"
                  ><span class="dot" [style.background]="r.state.color"></span
                  >{{ r.state.label | t }}</span
                >
                <span class="truncate font-mono text-[11.5px] text-mute">{{
                  r.database.server.name
                }}</span>
              </div>
              <!-- Its own control, above the card's link: the backups show below the list. -->
              <button
                type="button"
                class="relative z-10 -mx-1.5 flex items-center justify-between gap-3 rounded-md px-1.5 py-1 text-left text-[12px] hover:bg-hover"
                [attr.aria-expanded]="r === chosen()"
                aria-controls="database-backups"
                [attr.aria-label]="'Backups of {name}' | t: { name: r.database.name }"
                (click)="choose(r)"
              >
                <span class="text-mute">{{ 'Last backup' | t }}</span>
                <span class="flex items-center gap-1.5">
                  <span [class.text-mute]="r.last.dim" [style.color]="r.last.color">{{
                    r.last.t | t: r.last.values
                  }}</span>
                  <sk-icon
                    name="chevron-down"
                    class="text-[13px] text-mute transition-transform"
                    [class.rotate-180]="r === chosen()"
                  />
                </span>
              </button>
            </li>
          }
        </ul>
        @if (truncated()) {
          <div class="note">
            <sk-icon name="info-circle" class="text-mute" />
            <span>{{ 'Only the first 200 databases are listed, by name.' | t }}</span>
          </div>
        }
        @if (chosen(); as c) {
          <sk-backup-panel
            id="database-backups"
            [environment]="c.environment"
            [database]="c.database"
            [link]="c.link"
            (changed)="refresh()"
          />
        }
      } @else if (list.state() === 'loading') {
        <p role="status" class="text-[13px] text-mute2">{{ 'Loading…' | t }}</p>
      } @else if (list.state() === 'ready') {
        <div
          class="flex flex-col items-start gap-3 rounded-2xl border border-dashed border-ctl px-5 py-6"
        >
          <p class="text-[13px] text-mute2">{{ 'No database yet.' | t }}</p>
          <a class="btn btn-sm" [routerLink]="create()"
            ><sk-icon name="plus" />{{ 'New database' | t }}</a
          >
        </div>
      }
      <sk-orphan-backups [organizationId]="organizationId()" />
    </div>
  `,
})
export class DatabasesPage {
  private readonly api = inject(DatabaseApi);
  private readonly shell = inject(ShellContext);
  protected readonly organizationId = computed(() => this.shell.organizationId() ?? '');
  protected readonly create = computed(() => ['/orgs', this.organizationId(), 'databases', 'new']);
  /** One answer, so that its rows and what it says of them always come from the same one. */
  protected readonly list = new Collection<Answer>(async () => [await this.read()]);
  private readonly answer = computed(() => this.list.items().at(0));
  protected readonly truncated = computed(() => this.answer()?.truncated ?? false);
  protected readonly rows = computed(() =>
    (this.answer()?.rows ?? []).map((row) => {
      const { engine, major, volume, diskBytes } = row.database;
      return {
        ...row,
        engine: engineOf({ engine, major }),
        state: databaseState(row.database),
        last: lastBackup(row.database.backup),
        use: {
          values: {
            used: volume.usedBytes === null ? '—' : size(volume.usedBytes),
            size: size(diskBytes),
          },
          color: volume.usage === 'over' ? RED : volume.usage === 'high' ? AMBER : undefined,
        },
      };
    }),
  );
  private readonly injector = inject(Injector);
  private readonly wanted = signal<string | null>(null);
  /** The database whose backups show below: the one chosen, or the first. */
  protected readonly chosen = computed(() => {
    const rows = this.rows();
    return rows.find(({ database }) => database.id === this.wanted()) ?? rows.at(0) ?? null;
  });

  constructor() {
    effect(() => {
      if (this.organizationId()) void this.list.refresh();
    });
    effect((onCleanup) => {
      if (!this.rows().some(({ state, database }) => state.underway || goesOn(database))) return;
      const timer = setInterval(() => void this.list.refresh(), UNDERWAY_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
  }

  protected refresh(): void {
    void this.list.refresh();
  }

  /** Shows the backups of that database below the list, and brings them into view. */
  protected choose({ database }: Row): void {
    this.wanted.set(database.id);
    afterNextRender(
      () => {
        const still = globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
        globalThis.document
          .getElementById('database-backups')
          ?.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' });
      },
      { injector: this.injector },
    );
  }

  private async read(): Promise<Answer> {
    const organizationId = this.organizationId();
    const { items, truncated } = await this.api.everyDatabase(organizationId);
    const rows = items.map((database) => {
      const { project } = database;
      const environment = {
        organizationId,
        projectId: project.id,
        environmentId: database.environment.id,
      };
      return {
        database,
        environment,
        place: `${project.name} · ${database.environment.name}`,
        link: databaseLink(environment, database.id),
      };
    });
    return { rows, truncated };
  }
}
