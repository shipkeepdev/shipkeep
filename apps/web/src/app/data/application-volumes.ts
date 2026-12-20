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

import { shortDate } from '../dashboard/format';
import { DeliveryApi, type EnvironmentRef, type EnvironmentVolume } from '../delivery/delivery-api';
import { volumeUse } from '../delivery/volume-view';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { VolumeApi } from './volume-api';
import {
  backupCell,
  type DeclaredVolume,
  failureOfRestore,
  isNews,
  type LastRestore,
  lastRestore,
} from './volume-backup-view';
import { VolumeBackups } from './volume-backups';
import { type RestoredApplication, VolumeRestore } from './volume-restore';

/** How often the volumes are read again: soon while a backup or a restore is under way. */
const UNDERWAY_MS = 3_000;
const IDLE_MS = 30_000;

/**
 * Persistent storage of an application, as designed: its volumes with their size and their backups.
 * The one chosen shows its backups below. Moving the application takes a backup of each (ADR 0038).
 */
@Component({
  selector: 'sk-application-volumes',
  imports: [Icon, RouterLink, T, VolumeBackups, VolumeRestore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-4' },
  template: `
    @if (restoring(); as r) {
      <div
        class="note flex-wrap items-center"
        [class.note-warn]="r.stage === 'failed'"
        role="status"
      >
        <sk-icon
          [name]="r.stage === 'failed' ? 'alert-triangle' : 'history'"
          [class]="r.stage === 'failed' ? 'text-amber' : 'text-mute'"
        />
        <span class="min-w-[200px] flex-1">
          @if (r.stage === 'failed') {
            {{
              'The restore of {volumes} asked on {at} changed nothing.'
                | t: { volumes: r.volumes.join(', '), at: shortDate(r.at) }
            }}
            {{ failureOfRestore(r.failure ?? '') | t }}
          } @else {
            {{
              (r.stage === 'restoring'
                ? 'The backups of {volumes} are being brought back into new volumes since {at}. The app goes on until then.'
                : 'The data of {volumes} is back. The app is being deployed on it.'
              ) | t: { volumes: r.volumes.join(', '), at: shortDate(r.at) }
            }}
          }
        </span>
        @if (r.deploymentId; as id) {
          <a class="btn btn-xs" [routerLink]="['deployments', id]">{{
            'See the deployment' | t
          }}</a>
        }
      </div>
    }
    @if (unread()) {
      <div class="alert flex-wrap items-center justify-between" role="alert">
        <span>{{ 'The volumes of this app could not be read.' | t }}</span>
        <button type="button" class="btn btn-sm" (click)="load()">{{ 'Try again' | t }}</button>
      </div>
    }
    @if (rows().length) {
      <div class="card overflow-hidden">
        <div [class]="columns + ' grid-table th px-[18px] py-[11px] max-sm:hidden'">
          <span>{{ 'Volume' | t }}</span
          ><span>{{ 'Path' | t }}</span
          ><span>{{ 'Size' | t }}</span
          ><span>{{ 'Backup' | t }}</span>
        </div>
        @for (r of rows(); track r.declared.name) {
          <div
            [class]="
              columns +
              ' grid-table relative border-t border-line2 px-[18px] py-3 text-[12.5px] max-sm:nth-2:border-t-0' +
              (r.volume ? ' hover:bg-hover' : '') +
              (r === chosen() && rows().length > 1 ? ' bg-sel' : '')
            "
          >
            @if (r.volume && rows().length > 1) {
              <button
                type="button"
                class="truncate text-left font-mono text-fg2 after:absolute after:inset-0"
                [attr.aria-pressed]="r === chosen()"
                [attr.aria-label]="'Backups of {name}' | t: { name: r.declared.name }"
                (click)="wanted.set(r.declared.name)"
              >
                {{ r.declared.name }}
              </button>
            } @else {
              <span class="truncate font-mono text-fg2">{{ r.declared.name }}</span>
            }
            <span class="truncate font-mono text-fg3 max-sm:order-3">{{ r.declared.path }}</span>
            <span
              class="max-sm:order-2 max-sm:text-right"
              [class.text-dim]="r.use.dim"
              [style.color]="r.use.color"
              >{{ r.use.t | t: r.use.values }}</span
            >
            <span class="flex min-w-0 flex-col gap-0.5 max-sm:order-4 max-sm:items-end">
              <span
                class="flex items-center gap-[7px]"
                [class.text-dim]="r.backup.plan.dim"
                [style.color]="r.backup.plan.color"
              >
                @if (r.backup.plan.color; as color) {
                  <span class="dot shrink-0" [style.background]="color"></span>
                }
                {{ r.backup.plan.t | t: r.backup.plan.values }}
              </span>
              @if (r.backup.last; as last) {
                <span class="text-[11.5px] text-mute"
                  >{{ 'the last one' | t }} {{ last.t | t: last.values }}</span
                >
              }
            </span>
          </div>
        }
      </div>
      @if (stored().length) {
        <div class="note flex-wrap items-center">
          <sk-icon name="info-circle" class="text-mute" />
          <span class="min-w-[200px] flex-1">{{
            (stored().length === 1
              ? '{volumes} is a local volume: the replicas of this app stay on {server}.'
              : '{volumes} are local volumes: the replicas of this app stay on {server}.'
            ) | t: { volumes: names(), server: stored()[0].nodeName }
          }}</span>
          @if (!moving()) {
            <button
              type="button"
              class="btn btn-xs"
              [disabled]="goesOn()"
              (click)="moving.set(true)"
            >
              {{ 'Move to another server' | t }}
            </button>
          }
        </div>
        @if (moving()) {
          <sk-volume-restore
            [environment]="environment()"
            [application]="application()"
            [volumes]="stored()"
            (asked)="load()"
            (closed)="moving.set(false)"
          />
        }
      }
      @if (chosen(); as c) {
        @if (c.volume; as volume) {
          <sk-volume-backups
            [environment]="environment()"
            [application]="application()"
            [volume]="volume"
            [declared]="c.declared"
            [volumes]="stored()"
            (changed)="load()"
          />
        }
      }
    } @else {
      <div class="note">
        <span>{{
          'No volume: what a container writes is lost when it is replaced, at the next deployment. Declare volumes: in shipkeep.yml to keep files.'
            | t
        }}</span>
      </div>
    }
  `,
})
export class ApplicationVolumes {
  private readonly delivery = inject(DeliveryApi);
  private readonly api = inject(VolumeApi);
  readonly environment = input.required<EnvironmentRef>();
  readonly application = input.required<RestoredApplication>();
  /** `volumes:` of its configuration. */
  readonly declared = input.required<readonly DeclaredVolume[]>();
  /** Raised when one of its deployments moved: a restore is one, and a schedule waits for one. */
  readonly revision = input(0);

  protected readonly columns =
    'grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_minmax(0,1.3fr)] max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-y-1.5';
  protected readonly shortDate = shortDate;
  protected readonly failureOfRestore = failureOfRestore;
  private readonly live = signal<readonly EnvironmentVolume[] | null>(null);
  private readonly last = signal<LastRestore | null>(null);
  protected readonly unread = signal(false);
  protected readonly moving = signal(false);
  protected readonly wanted = signal<string | null>(null);

  protected readonly rows = computed(() => {
    const live = this.live();
    return this.declared().map((declared) => {
      const volume = live?.find(({ name }) => name === declared.name);
      return {
        declared,
        volume: volume ?? null,
        use: volume
          ? volumeUse(volume)
          : { t: live ? 'created at the next deployment' : '—', values: undefined, dim: true },
        backup: backupCell(declared, volume),
      };
    });
  });
  /** Those its server has: what is backed up, restored and moved. */
  protected readonly stored = computed(() => this.rows().flatMap(({ volume }) => volume ?? []));
  protected readonly names = computed(() =>
    this.stored()
      .map(({ name }) => name)
      .join(', '),
  );
  protected readonly chosen = computed(() => {
    const rows = this.rows().filter(({ volume }) => volume !== null);
    return rows.find(({ declared }) => declared.name === this.wanted()) ?? rows.at(0) ?? null;
  });
  /** The last restore, while it goes on and for a week when it changed nothing. */
  protected readonly restoring = computed(() => {
    const last = this.last();
    return last && isNews(last) ? last : null;
  });
  protected readonly goesOn = computed(() => {
    const stage = this.last()?.stage;
    return stage === 'restoring' || stage === 'switching';
  });
  private readonly soon = computed(
    () => this.goesOn() || this.stored().some(({ backup }) => backup?.underway === true),
  );
  private readonly applicationId = computed(() => this.application().id);
  #loads = 0;

  constructor() {
    effect(() => {
      this.applicationId();
      untracked(() => {
        this.live.set(null);
        this.last.set(null);
        this.moving.set(false);
        this.wanted.set(null);
      });
    });
    effect(() => {
      this.applicationId();
      this.revision();
      untracked(() => void this.load());
    });
    effect((onCleanup) => {
      const timer = setInterval(() => void this.load(), this.soon() ? UNDERWAY_MS : IDLE_MS);
      onCleanup(() => {
        clearInterval(timer);
      });
    });
  }

  protected async load(): Promise<void> {
    const load = ++this.#loads;
    const [environment, id] = [this.environment(), this.applicationId()];
    const [volumes, restores] = await Promise.all([
      this.delivery.environmentVolumes(environment).catch(() => null),
      this.api.restores(environment, id).catch(() => null),
    ]);
    if (load !== this.#loads) return;
    if (volumes)
      this.live.set(
        volumes.items.filter(
          ({ application, detachedAt }) => application?.id === id && detachedAt === null,
        ),
      );
    if (restores) this.last.set(lastRestore(restores));
    this.unread.set(volumes === null && this.live() === null);
  }
}
