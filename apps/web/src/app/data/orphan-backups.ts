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

import { AccessApi } from '../access/access-api';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { BackupHistory } from './backup-history';
import { ago } from './backup-view';
import { type Backup, DatabaseApi } from './database-api';
import { engineOf } from './database-view';

/** The backups one deleted database left. */
interface Left {
  readonly key: string;
  readonly name: string;
  readonly place: string;
  readonly environment: EnvironmentRef;
  readonly backups: readonly Backup[];
  readonly administers: boolean;
}

/**
 * Backups outlive their database (ADR 0038, section 8): those of deleted ones stay listed here until
 * someone deletes them. Nothing shows while there is none.
 */
@Component({
  selector: 'sk-orphan-backups',
  imports: [BackupHistory, Icon, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-3 empty:hidden' },
  template: `
    @if (rows().length || unread()) {
      <section class="mt-2 flex flex-col gap-3" aria-labelledby="orphans-title">
        <div>
          <h2 id="orphans-title" class="sec-title">{{ 'Backups of deleted databases' | t }}</h2>
          <p class="sec-desc text-pretty">
            {{ 'They stay in your bucket until you delete them, each on its own.' | t }}
          </p>
        </div>
        @if (unread()) {
          <div class="alert flex-wrap items-center justify-between" role="alert">
            <span>{{ 'The backups could not be read.' | t }}</span>
            <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
          </div>
        }
        @if (rows().length) {
          <ul class="card m-0 flex list-none flex-col p-0">
            @for (r of rows(); track r.key) {
              <li class="flex flex-col gap-3 border-t border-line2 px-[18px] py-3 first:border-t-0">
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <div class="min-w-0">
                    <div class="font-mono text-[12.5px] wrap-anywhere text-fg">{{ r.name }}</div>
                    <div class="mt-0.5 text-[11.5px] text-dim">
                      {{ r.engine }} · {{ r.place }} · {{ r.count.t | t: r.count.values }}
                      @if (r.last; as last) {
                        · {{ 'the last one' | t }} {{ last.t | t: last.values }}
                      }
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn btn-sm"
                    [attr.aria-expanded]="open() === r.key"
                    [attr.aria-label]="'Backups of {name}' | t: { name: r.name }"
                    (click)="toggle(r.key)"
                  >
                    {{ (open() === r.key ? 'Hide' : 'Show') | t }}
                  </button>
                </div>
                @if (open() === r.key) {
                  <sk-backup-history
                    [backups]="r.backups"
                    [chart]="false"
                    [restoresIn]="r.environment"
                    [removableIn]="r.administers ? r.environment : null"
                    (removed)="load()"
                  />
                }
              </li>
            }
          </ul>
        }
        @for (place of cut(); track place) {
          <div class="note">
            <sk-icon name="info-circle" class="text-mute" />
            <span>{{
              'Only the 100 latest are listed for {place}. The older ones show once you delete some.'
                | t: { place }
            }}</span>
          </div>
        }
      </section>
    }
  `,
})
export class OrphanBackups {
  private readonly api = inject(DatabaseApi);
  private readonly access = inject(AccessApi);
  readonly organizationId = input.required<string>();
  private readonly left = signal<readonly Left[]>([]);
  protected readonly unread = signal(false);
  /** The environments that have more of them than one answer lists. */
  protected readonly cut = signal<readonly string[]>([]);
  protected readonly open = signal<string | null>(null);
  protected readonly rows = computed(() =>
    this.left().map((left) => {
      const good = left.backups.filter(({ state }) => state === 'succeeded');
      const [latest] = left.backups;
      return {
        ...left,
        engine: engineOf(latest).title,
        count: {
          t: good.length === 1 ? '{n} good backup' : '{n} good backups',
          values: { n: good.length },
        },
        last: good.length ? ago(good[0].endedAt ?? good[0].createdAt) : null,
      };
    }),
  );
  #loads = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      untracked(() => {
        this.left.set([]);
        this.cut.set([]);
        this.open.set(null);
        void this.load();
      });
    });
  }

  protected toggle(key: string): void {
    this.open.update((open) => (open === key ? null : key));
  }

  protected async load(): Promise<void> {
    const load = ++this.#loads;
    const organizationId = this.organizationId();
    if (!organizationId) return;
    try {
      const places = await this.api.places(organizationId);
      const cut: string[] = [];
      const left = await Promise.all(
        places.map(async ({ project, environment }): Promise<readonly Left[]> => {
          const ref = { organizationId, projectId: project.id, environmentId: environment.id };
          const { items: orphans, truncated } = await this.api.orphanBackups(ref);
          if (truncated) cut.push(`${project.name} · ${environment.name}`);
          if (!orphans.length) return [];
          const administers = await this.access.administers(ref);
          // Two deleted databases may have had one name: each has its own folder in the bucket.
          const byDatabase = new Map<string, Backup[]>();
          for (const backup of orphans) {
            const folder = backup.destination.objectKey.split('/').at(-2) ?? '';
            byDatabase.set(folder, [...(byDatabase.get(folder) ?? []), backup]);
          }
          return [...byDatabase].map(([key, backups]) => ({
            key: `${environment.id}/${key}`,
            name: backups[0].databaseName,
            place: `${project.name} · ${environment.name}`,
            environment: ref,
            backups,
            administers,
          }));
        }),
      );
      if (load !== this.#loads) return;
      this.cut.set(cut.sort());
      this.left.set(left.flat().sort((a, b) => a.name.localeCompare(b.name)));
      this.unread.set(false);
    } catch {
      // A backup left behind must not vanish from view.
      if (load === this.#loads) this.unread.set(true);
    }
  }
}
