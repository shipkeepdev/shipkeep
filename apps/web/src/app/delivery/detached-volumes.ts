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

import { BLUE, RED, shortDate } from '../dashboard/format';
import { ago, backupState, keptText } from '../data/backup-view';
import { type VolumeBackup, VolumeApi } from '../data/volume-api';
import { volumeRefusalOf } from '../data/volume-backup-view';
import { MutationRunner } from '../identity/mutation-runner';
import { Icon } from '../shell/icon';
import { I18n, LocalDate, T } from '../ui/i18n';
import { ConfirmByName } from '../workspace/confirm-by-name';

import { reasonText } from './agent-action-rows';
import { DeliveryApi, type EnvironmentRef, type EnvironmentVolume } from './delivery-api';
import { type Text } from './deployment-view';
import { volumeTitle, volumeUse } from './volume-view';

/** How often the list is read again while a server deletes files, or a restore writes some. */
const DELETING_MS = 4000;

/** What a refusal means; each leaves the volume as it is and spends no confirmation. */
export const REFUSED: Readonly<Record<string, string>> = {
  volume_attached: 'This volume is used again, so its files were not deleted.',
  volume_being_copied: 'A copy of this volume is under way. Delete it once the copy has ended.',
  volume_restoring: 'A restore uses this volume. Delete it once the restore has ended.',
  volume_removal_requested: 'This volume is already being deleted.',
  server_not_connected:
    'Its server is not connected, and only it can delete these files. Try again once it is back.',
};

/** What a restore has to do with a volume that nothing mounts, by the API's code. */
const RESTORES: ReadonlyMap<string, string> = new Map([
  ['fills', 'A restore writes to it now, since {at}.'],
  ['failed', 'Left by a restore that failed on {at}.'],
  ['replaced', 'What its database held before it was restored on {at}.'],
]);
export function restoreText({ restore }: Pick<EnvironmentVolume, 'restore'>): Text | null {
  const t = RESTORES.get(restore?.what ?? '');
  return restore && t ? { t, values: { at: shortDate(restore.at) } } : null;
}

/**
 * The volumes of an environment that nothing uses any more (ADR 0038, section 8): their files stay
 * until someone deletes them, each on its typed name (SPEC 3.6). Hidden while there is none.
 */
@Component({
  selector: 'sk-detached-volumes',
  imports: [ConfirmByName, Icon, LocalDate, T],
  providers: [MutationRunner],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col gap-3 empty:hidden' },
  template: `
    @if (rows().length || done() || unread() || refusal() || truncated()) {
      <section class="flex flex-col gap-3" aria-labelledby="detached-title">
        <div>
          <h2 id="detached-title" class="sec-title">{{ 'Volumes nothing uses' | t }}</h2>
          <p class="sec-desc text-pretty">
            {{
              'Files left by an application that was deleted, or that no longer names the volume in its shipkeep.yml, and by a database that was restored in place. They stay on their server until you delete them.'
                | t
            }}
          </p>
        </div>
        @if (unread()) {
          <div class="alert flex-wrap items-center justify-between" role="alert">
            <span>{{ 'The volumes of this environment could not be read.' | t }}</span>
            <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
          </div>
        }
        @if (done(); as message) {
          <p class="alert alert-ok" role="status">{{ message.t | t: message.values }}</p>
        }
        @if (refusal() ?? runner.problem(); as problem) {
          <div class="alert" role="alert">{{ problem | t }}</div>
        }
        @if (rows().length) {
          <ul class="card m-0 flex list-none flex-col p-0">
            @for (r of rows(); track r.volume.id) {
              <li
                class="flex flex-wrap items-center justify-between gap-3 border-t border-line2 px-[18px] py-3 first:border-t-0"
              >
                <div class="min-w-0">
                  <div class="font-mono text-[12.5px] wrap-anywhere text-fg">{{ r.title }}</div>
                  <div class="mt-0.5 text-[11.5px] text-dim">
                    {{ r.use.t | t: r.use.values }} ·
                    {{
                      'on {server} · unused since {since}'
                        | t
                          : {
                              server: r.volume.nodeName,
                              since: (r.volume.detachedAt | localDate: 'mediumDate'),
                            }
                    }}
                    @if (r.volume.serverRemoved) {
                      · {{ 'server removed' | t }}
                    }
                  </div>
                  @if (r.restore; as why) {
                    <div class="mt-0.5 text-[11.5px] text-pretty text-fg3">
                      {{ why.t | t: why.values }}
                    </div>
                  }
                </div>
                <div class="flex flex-wrap items-center gap-4">
                  @if (r.state; as s) {
                    <span class="flex items-center gap-[7px] text-[12.5px]" [style.color]="s.color"
                      ><span class="dot shrink-0" [style.background]="s.color"></span
                      >{{ s.text }}</span
                    >
                  }
                  @if (!r.deleting && !r.filling) {
                    <button
                      type="button"
                      class="btn btn-sm"
                      [disabled]="runner.busy()"
                      [attr.aria-label]="'Delete {name}' | t: { name: r.title }"
                      (click)="start(r.volume)"
                    >
                      {{ 'Delete' | t }}
                    </button>
                  }
                </div>
              </li>
            }
          </ul>
        }
        @if (truncated()) {
          <div class="note">
            <sk-icon name="info-circle" class="text-mute" />
            <span>{{ 'Only the 200 fullest volumes are listed.' | t }}</span>
          </div>
        }
      </section>
    }

    @if (removing(); as v) {
      <sk-confirm-by-name
        [heading]="i18n.t('Delete {name}', { name: v.name })"
        [resourceName]="v.name"
        [fieldLabel]="i18n.t('Volume name')"
        [actionLabel]="i18n.t(v.serverRemoved ? 'Remove the entry' : 'Delete the files')"
        [busyLabel]="i18n.t(asking() ? 'Asking…' : 'Deleting…')"
        [keepLabel]="i18n.t('Keep it')"
        [typeLabel]="i18n.t('This cannot be undone. Type its name to confirm:')"
        [busy]="runner.busy()"
        [blocked]="!!runner.cooldown() || v.backup?.underway === true"
        (confirmed)="remove(v, $event)"
        (cancelled)="keep()"
      >
        @let use = held(v);
        <p class="font-mono text-[12.5px] wrap-anywhere text-fg2">
          {{ title(v) }} · <span class="inline-block">{{ use.t | t: use.values }}</span>
        </p>
        @if (v.serverRemoved) {
          <p class="my-2">
            {{
              'Its server was removed from Shipkeep, so only this entry goes: the files stay on the disk of {server}.'
                | t: { server: v.nodeName }
            }}
          </p>
        } @else {
          <p class="my-2">
            @if (v.backup?.lastSucceededAt; as at) {
              @let age = ago(at);
              {{
                'Its files are deleted from {server} for good. Its last good backup is from {age}: what was written since is lost.'
                  | t: { server: v.nodeName, age: (age.t | t: age.values) }
              }}
            } @else {
              {{
                'Its files are deleted from {server}, and nothing can bring them back.'
                  | t: { server: v.nodeName }
              }}
            }
          </p>
          @if (v.restore?.what === 'replaced') {
            <p class="my-2 text-amber">
              {{
                'It holds what its database had before it was restored: what was written after that backup is nowhere else.'
                  | t
              }}
            </p>
          }
          @if (v.application; as application) {
            <p class="my-2">
              {{
                'If {application} names this volume again in its shipkeep.yml, it finds these files as they are: keep them if that may happen.'
                  | t: { application: application.name }
              }}
            </p>
          }
        }
        @if (kept(); as text) {
          <p class="my-2">{{ text.t | t: text.values }}</p>
        }
        @if (!v.serverRemoved && v.backup; as backup) {
          @if (backup.underway) {
            <p class="my-2" role="status">
              {{ 'A backup is under way. The files can be deleted once it has ended.' | t }}
            </p>
          } @else {
            @if (unsaved(); as why) {
              <p class="my-2 text-rose" role="alert">
                @for (text of why; track text) {
                  {{ text | t }}
                }
              </p>
            }
            <p class="my-2.5">
              <button
                type="button"
                class="btn btn-sm"
                [disabled]="runner.busy() || !!runner.cooldown()"
                (click)="backUp(v)"
              >
                {{ 'Back it up first' | t }}
              </button>
            </p>
          }
        }
      </sk-confirm-by-name>
    }
  `,
})
export class DetachedVolumes {
  private readonly api = inject(DeliveryApi);
  private readonly copies = inject(VolumeApi);
  protected readonly runner = inject(MutationRunner);
  protected readonly i18n = inject(I18n);
  readonly environment = input.required<EnvironmentRef>();

  private readonly volumes = signal<readonly EnvironmentVolume[]>([]);
  protected readonly truncated = signal(false);
  /** The last read failed: what was read before stays, with a way to read again. */
  protected readonly unread = signal(false);
  protected readonly refusal = signal<string | null>(null);
  private readonly chosen = signal<string | null>(null);
  /** The one whose name is asked, as it was last read. */
  protected readonly removing = computed(
    () =>
      this.volumes().find(
        ({ id, removal }) => id === this.chosen() && removal?.state !== 'requested',
      ) ?? null,
  );
  /** Its backups, once they are read. */
  private readonly backups = signal<readonly VolumeBackup[] | null>(null);
  /** How many of them stay in the bucket. */
  protected readonly kept = computed(() => keptText(this.backups() ?? []));
  private readonly latest = computed(() => {
    const latest = this.backups()?.at(0);
    return latest ? backupState(latest) : null;
  });
  protected readonly asking = signal(false);
  private readonly notAsked = signal<string | null>(null);
  /** Why the backup wanted before the deletion was not made. */
  protected readonly unsaved = computed((): readonly string[] | null => {
    const [refused, failed] = [this.notAsked(), this.latest()?.why];
    return refused ? [refused] : failed ? ['The last backup failed.', failed] : null;
  });
  /** What the last deletion did, once it ended. */
  protected readonly done = signal<Text | null>(null);
  protected readonly held = volumeUse;
  protected readonly ago = ago;
  protected readonly title = (volume: EnvironmentVolume): string => volumeTitle(volume);
  protected readonly rows = computed(() =>
    this.volumes().map((volume) => {
      const deleting = volume.removal?.state === 'requested';
      return {
        volume,
        title: volumeTitle(volume),
        use: volumeUse(volume),
        deleting,
        filling: volume.restore?.what === 'fills',
        restore: restoreText(volume),
        state: deleting
          ? { text: this.i18n.t('deleting'), color: BLUE }
          : volume.removal
            ? { text: this.notDeleted(reasonText(volume.removal.reason)), color: RED }
            : null,
      };
    }),
  );
  private readonly following = computed(
    () =>
      (this.removing() !== null &&
        (this.removing()?.backup?.underway === true || this.latest()?.underway === true)) ||
      this.rows().some((row) => row.deleting || row.filling),
  );
  #loads = 0;

  constructor() {
    effect(() => {
      this.environment();
      untracked(() => {
        this.volumes.set([]);
        this.truncated.set(false);
        this.unread.set(false);
        this.refusal.set(null);
        this.chosen.set(null);
        this.done.set(null);
        this.runner.reset();
        void this.load();
      });
    });
    effect((onCleanup) => {
      if (!this.following()) return;
      const timer = setInterval(() => void this.load(), DELETING_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
  }

  protected async load(): Promise<void> {
    const load = ++this.#loads;
    try {
      const { items, truncated } = await this.api.environmentVolumes(this.environment());
      if (load !== this.#loads) return;
      // One that was being deleted and is not listed any more: its server says the files are gone.
      const gone = this.volumes().find(
        (volume) =>
          volume.removal?.state === 'requested' && !items.some((item) => item.id === volume.id),
      );
      if (gone && !truncated)
        this.done.set({ t: 'The files of {name} are deleted.', values: { name: gone.name } });
      this.volumes.set(items.filter((volume) => volume.detachedAt !== null));
      this.truncated.set(truncated);
      this.unread.set(false);
      if (this.removing()) await this.readBackups();
    } catch {
      // Files left behind must not vanish from view: the section says it could not read.
      if (load === this.#loads) this.unread.set(true);
    }
  }

  /** Those of the volume whose name is asked. Without them, the age of the last one is still said. */
  private async readBackups(): Promise<void> {
    const volume = this.removing();
    if (!volume?.backup) return;
    const backups = await this.copies.backups(this.environment(), volume.id).catch(() => null);
    if (volume.id === this.chosen()) this.backups.set(backups);
  }

  protected start(volume: EnvironmentVolume): void {
    if (this.runner.busy()) return;
    this.runner.reset();
    this.refusal.set(null);
    this.notAsked.set(null);
    this.done.set(null);
    this.backups.set(null);
    this.chosen.set(volume.id);
    void this.readBackups();
  }

  protected keep(): void {
    this.chosen.set(null);
    this.runner.reset();
  }

  /** Makes a last backup while the name waits to be typed: the deletion is for afterwards. */
  protected async backUp({ id }: EnvironmentVolume): Promise<void> {
    this.notAsked.set(null);
    this.asking.set(true);
    const outcome = await this.runner.run({ backUp: id }, () =>
      this.copies.backUp(this.environment(), id),
    );
    this.asking.set(false);
    if (!outcome.ok) {
      const known = volumeRefusalOf(this.runner.problemCode());
      if (known) {
        // Nothing changed: the next try is a new one.
        this.notAsked.set(known);
        this.runner.reset();
      }
    }
    await this.load();
  }

  protected async remove(volume: EnvironmentVolume, typed: string): Promise<void> {
    const environment = this.environment();
    const outcome = await this.runner.run({ volume: volume.id, name: typed }, async () => {
      const confirmation = await this.api.confirmVolumeRemoval(
        environment.organizationId,
        volume.id,
        typed,
      );
      return this.api.removeVolume(environment, volume.id, confirmation);
    });
    if (environment !== this.environment()) return;
    if (outcome.ok) {
      this.chosen.set(null);
      if (outcome.value === null)
        this.done.set({
          t: 'The entry of {name} is removed. Its files stay on the disk of {server}.',
          values: { name: volume.name, server: volume.nodeName },
        });
    } else {
      const refusal = REFUSED[this.runner.problemCode() ?? ''];
      if (!refusal) return;
      // Nothing changed and no confirmation was spent: another one can be asked at once.
      this.keep();
      this.refusal.set(refusal);
    }
    await this.load();
  }

  private notDeleted(reason: string | null): string {
    const text = this.i18n.t('not deleted');
    if (!reason) return text;
    return `${text}${this.i18n.language() === 'fr' ? ' : ' : ': '}${this.i18n.t(reason)}`;
  }
}
