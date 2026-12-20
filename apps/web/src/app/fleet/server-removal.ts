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

import { ago, keptText } from '../data/backup-view';
import { DatabaseApi } from '../data/database-api';
import { VolumeApi } from '../data/volume-api';
import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Text } from '../delivery/deployment-view';
import { volumeTitle, volumeUse } from '../delivery/volume-view';
import { MutationRunner } from '../identity/mutation-runner';
import { I18n, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { FleetApi, type FleetNode, type ServerVolume, type ServerVolumeList } from './fleet-api';

/**
 * The volumes whose backups are counted, each with a request. The age of the last one is said of
 * every volume.
 */
const COUNTED = 50;

/** What a database or a volume leaves in the bucket when its server goes. */
interface Left {
  readonly texts: readonly Text[];
  /** Nothing is, or nobody knows. */
  readonly missing: boolean;
}

/**
 * Asks for a server's name before it is removed, with the volumes it stores: their data stays on
 * its disk, out of reach (ADR 0038, section 8). The request names each of them, so a server is
 * never removed on a list that is unknown, incomplete or out of date.
 */
@Component({
  selector: 'sk-server-removal',
  imports: [ConfirmByName, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <sk-confirm-by-name
      [heading]="i18n.t('Remove {name}', { name: node().name })"
      [resourceName]="node().name"
      [fieldLabel]="i18n.t('Server name')"
      [actionLabel]="i18n.t('Remove the server')"
      [busyLabel]="i18n.t('Removing…')"
      [keepLabel]="i18n.t('Keep it')"
      [typeLabel]="i18n.t('This cannot be undone. Type its name to confirm:')"
      [busy]="runner.busy()"
      [blocked]="!complete() || !!runner.cooldown()"
      [revision]="revision()"
      (confirmed)="remove($event)"
      (cancelled)="cancelled.emit()"
    >
      <p>{{ 'Its certificates are revoked and its agent is disconnected.' | t }}</p>
      @if (revision()) {
        <p class="mt-2 text-amber" role="alert">
          {{
            'The volumes it stores have changed since you opened this. Read the list again, then type its name.'
              | t
          }}
        </p>
      }
      @if (failed()) {
        <p class="mt-2 text-rose" role="alert">
          {{ 'The volumes it stores could not be read, so it is not removed yet.' | t }}
        </p>
        <div class="my-2.5">
          <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
        </div>
      } @else if (stored(); as list) {
        @if (list.truncated) {
          <p class="mt-2 text-amber">
            {{
              'It stores more volumes than can be listed here. Delete those that nothing uses any more, then remove it.'
                | t
            }}
          </p>
        }
        @if (rows().length) {
          <p class="mt-2">
            {{
              'These volumes stay on its disk, out of reach of Shipkeep. Copy what you need before you remove it:'
                | t
            }}
          </p>
          <ul
            class="my-2.5 flex max-h-[260px] flex-col gap-2.5 overflow-y-auto rounded-xl border border-line px-3.5 py-3 text-[12.5px]"
            tabindex="0"
            [attr.aria-label]="'Volumes' | t"
          >
            @for (row of rows(); track row.id) {
              <li>
                <span class="block font-mono wrap-anywhere text-fg2"
                  >{{ row.title }} ·
                  <span class="inline-block">{{ row.use.t | t: row.use.values }}</span></span
                >
                <span class="block text-mute2">{{ row.place }}</span>
                @if (row.backup; as b) {
                  @for (text of b.texts; track text.t) {
                    <span
                      class="block"
                      [class.text-amber]="b.missing"
                      [class.text-fg3]="!b.missing"
                      >{{ text.t | t: text.values }}</span
                    >
                  }
                }
              </li>
            }
          </ul>
        }
      } @else {
        <p class="mt-2" role="status">{{ 'Reading the volumes it stores…' | t }}</p>
      }
    </sk-confirm-by-name>
  `,
})
export class ServerRemoval {
  private readonly api = inject(FleetApi);
  private readonly databases = inject(DatabaseApi);
  private readonly volumes = inject(VolumeApi);
  protected readonly i18n = inject(I18n);
  /** The page's own: its other actions wait for a removal, and it shows what went wrong. */
  protected readonly runner = inject(MutationRunner);
  readonly organizationId = input.required<string>();
  readonly node = input.required<FleetNode>();
  readonly removed = output();
  readonly cancelled = output();

  /** Null until they are read. */
  protected readonly stored = signal<ServerVolumeList | null>(null);
  protected readonly failed = signal(false);
  /** How many times the list was out of date when the removal was asked. */
  protected readonly revision = signal(0);
  protected readonly complete = computed(() => this.stored()?.truncated === false);
  protected readonly rows = computed(() =>
    (this.stored()?.items ?? []).map((volume) => ({
      id: volume.id,
      title: volumeTitle(volume),
      use: volumeUse(volume),
      place: `${volume.project.name} · ${volume.environment.name}`,
      backup: this.backups().get(volume.id) ?? null,
    })),
  );
  /** What is left elsewhere of the data of each volume, by its id, once it is read. */
  private readonly backups = signal<ReadonlyMap<string, Left>>(new Map());
  #loads = 0;

  constructor() {
    effect(() => {
      this.organizationId();
      this.node();
      untracked(() => {
        this.revision.set(0);
        void this.load();
      });
    });
  }

  protected async load(): Promise<void> {
    const load = ++this.#loads;
    this.stored.set(null);
    this.failed.set(false);
    const list = await this.api
      .volumes(this.organizationId(), { nodeId: this.node().id })
      .catch(() => null);
    if (load !== this.#loads) return;
    this.stored.set(list);
    this.failed.set(!list);
    this.backups.set(
      new Map(
        (list?.items ?? []).flatMap((volume) =>
          volume.backup ? [[volume.id, this.left(volume.backup.lastSucceededAt)]] : [],
        ),
      ),
    );
    void this.countBackups(list?.items ?? [], load);
    for (const volume of list?.items ?? []) void this.readBackups(volume, load);
  }

  /**
   * What stays of its data: the age of the last good backup, and how many there are once they are
   * read (ADR 0038, section 8).
   */
  private left(at: string | null, backups: Parameters<typeof keptText>[0] = []): Left {
    if (at === null)
      return {
        texts: [{ t: 'It is not backed up: its data is lost with the server.' }],
        missing: true,
      };
    const [age, kept] = [ago(at), keptText(backups)];
    return {
      texts: [
        { t: 'Last good backup: {age}.', values: { age: this.i18n.t(age.t, age.values) } },
        ...(kept ? [kept] : []),
      ],
      missing: false,
    };
  }

  /** Those of a database, which the list of volumes says nothing of. */
  private async readBackups(volume: ServerVolume, load: number): Promise<void> {
    if (!volume.database) return;
    const { id } = volume.database;
    const environment = this.environmentOf(volume);
    const left = await Promise.all([
      this.databases.database(environment, id),
      this.databases.backups(environment, id),
    ]).then(
      ([database, backups]) => this.left(database.backup.lastSucceededAt, backups),
      (): Left => ({ texts: [{ t: 'Its backups could not be read.' }], missing: true }),
    );
    this.say(volume, left, load);
  }

  /** How many each volume of an application leaves, one after another until one cannot be read. */
  private async countBackups(volumes: readonly ServerVolume[], load: number): Promise<void> {
    const backedUp = volumes.filter(({ backup }) => backup?.lastSucceededAt).slice(0, COUNTED);
    for (const volume of backedUp) {
      const backups = await this.volumes
        .backups(this.environmentOf(volume), volume.id)
        .catch(() => null);
      if (!backups || load !== this.#loads) return;
      this.say(volume, this.left(volume.backup?.lastSucceededAt ?? null, backups), load);
    }
  }

  private environmentOf({ project, environment }: ServerVolume): EnvironmentRef {
    return {
      organizationId: this.organizationId(),
      projectId: project.id,
      environmentId: environment.id,
    };
  }
  private say({ id }: ServerVolume, left: Left, load: number): void {
    if (load === this.#loads) this.backups.update((known) => new Map([...known, [id, left]]));
  }

  protected async remove(name: string): Promise<void> {
    const organizationId = this.organizationId();
    const node = this.node();
    const volumes = (this.stored()?.items ?? []).map((volume) => volume.id);
    const outcome = await this.runner.run({ remove: node.id, name, volumes }, async () => {
      const confirmation = await this.api.confirmRemoval(organizationId, node, name);
      await this.api.removeNode(organizationId, node.id, confirmation, volumes);
    });
    if (outcome.ok) {
      this.removed.emit();
    } else if (this.runner.problemCode() === 'node_holds_volumes') {
      // Nothing was removed, and the confirmation was not spent: the new list is shown first.
      this.runner.reset();
      this.revision.update((n) => n + 1);
      await this.load();
    }
  }
}
