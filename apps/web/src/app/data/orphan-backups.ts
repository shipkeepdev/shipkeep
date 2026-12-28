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
import { I18n, T } from '../ui/i18n';

import { BackupHistory } from './backup-history';
import { ago } from './backup-view';
import { type AnyBackup, DatabaseApi } from './database-api';
import { engineOf } from './database-view';
import { RestorePanel } from './restore-panel';
import { VolumeApi } from './volume-api';

/** The backups one deleted database, or one deleted volume, left. */
interface Left {
  readonly key: string;
  readonly name: string;
  readonly place: string;
  readonly environment: EnvironmentRef;
  readonly backups: readonly AnyBackup[];
  readonly administers: boolean;
}

/** A database's name, or a volume's with that of its application. */
const nameOf = ({ databaseName, applicationName, volumeName }: AnyBackup): string =>
  databaseName ?? [applicationName, volumeName].filter(Boolean).join(' · ');

/**
 * Backups outlive what they copied (ADR 0038, section 8): those of deleted databases, and of deleted
 * volumes of applications, stay listed here until someone deletes them.
 */
@Component({
  selector: 'sk-orphan-backups',
  imports: [BackupHistory, Icon, RestorePanel, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-3' },
  template: `
    @if (rows().length || unread()) {
      <section class="flex flex-col gap-3" aria-labelledby="orphans-title">
        <div>
          <h2 id="orphans-title" class="sec-title">
            {{
              (volumes()
                ? 'Backups of deleted databases and volumes'
                : 'Backups of deleted databases'
              ) | t
            }}
          </h2>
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
                  @if (r.volume) {
                    <p class="text-[12.5px] text-pretty text-mute2">
                      {{
                        'An app of this environment with a volume of this name can take one of them back: its storage section offers them when it restores.'
                          | t
                      }}
                    </p>
                  }
                  <sk-backup-history
                    [backups]="r.backups"
                    [restores]="!r.volume"
                    [chart]="false"
                    [restorePanel]="restore"
                    [removableIn]="r.administers ? r.environment : null"
                    (removed)="load()"
                  />
                  <ng-template #restore let-backup let-close="close">
                    <sk-restore-panel
                      [environment]="r.environment"
                      [backup]="backup"
                      (closed)="close()"
                    />
                  </ng-template>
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
    } @else if (reading()) {
      <p role="status" class="text-[13px] text-mute2">{{ 'Loading…' | t }}</p>
    } @else {
      <p
        class="rounded-2xl border border-dashed border-ctl px-5 py-6 text-[13px] text-pretty text-mute2"
      >
        {{
          'Nothing here. When a database or a volume is deleted, the backups that it leaves in your bucket show here until you delete them.'
            | t
        }}
      </p>
    }
  `,
})
export class OrphanBackups {
  private readonly api = inject(DatabaseApi);
  private readonly volumeApi = inject(VolumeApi);
  private readonly access = inject(AccessApi);
  private readonly i18n = inject(I18n);
  readonly organizationId = input.required<string>();
  private readonly left = signal<readonly Left[]>([]);
  protected readonly unread = signal(false);
  protected readonly reading = signal(true);
  /** The environments that have more of them than one answer lists. */
  protected readonly cut = signal<readonly string[]>([]);
  protected readonly open = signal<string | null>(null);
  protected readonly rows = computed(() =>
    this.left().map((left) => {
      const good = left.backups.filter(({ state }) => state === 'succeeded');
      const [latest] = left.backups;
      return {
        ...left,
        volume: latest.subject === 'volume',
        engine:
          latest.engine !== null && latest.major !== null
            ? engineOf({ engine: latest.engine, major: latest.major }).title
            : this.i18n.t('Volume'),
        count: {
          t: good.length === 1 ? '{n} good backup' : '{n} good backups',
          values: { n: good.length },
        },
        last: good.length ? ago(good[0].endedAt ?? good[0].createdAt) : null,
      };
    }),
  );
  protected readonly volumes = computed(() => this.rows().some(({ volume }) => volume));
  #loads = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      untracked(() => {
        this.left.set([]);
        this.cut.set([]);
        this.open.set(null);
        this.reading.set(true);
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
          const [databases, volumes] = await Promise.all([
            this.api.orphanBackups(ref),
            this.volumeApi.leftByDeleted(ref),
          ]);
          if (databases.truncated || volumes.truncated)
            cut.push(`${project.name} · ${environment.name}`);
          const orphans: readonly AnyBackup[] = [...databases.items, ...volumes.items];
          if (!orphans.length) return [];
          const administers = await this.access.administers(ref);
          // Two deleted databases may have had one name: each has its own folder in the bucket.
          const byDatabase = new Map<string, AnyBackup[]>();
          for (const backup of orphans) {
            const folder = backup.destination.objectKey.split('/').at(-2) ?? '';
            byDatabase.set(folder, [...(byDatabase.get(folder) ?? []), backup]);
          }
          return [...byDatabase].map(([key, backups]) => ({
            key: `${environment.id}/${key}`,
            name: nameOf(backups[0]),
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
    } finally {
      if (load === this.#loads) this.reading.set(false);
    }
  }
}
