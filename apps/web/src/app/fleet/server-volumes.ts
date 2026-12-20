import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { volumeOwner, volumeUse } from '../delivery/volume-view';
import { Icon } from '../shell/icon';
import { T } from '../ui/i18n';

import { type ServerVolume, type ServerVolumeList } from './fleet-api';

/**
 * The volumes one server stores, the fullest first, with what each holds of its size (ADR 0038,
 * section 9). Nothing is shown on a server without any.
 */
@Component({
  selector: 'sk-server-volumes',
  imports: [Icon, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (rows().length) {
      <section class="flex flex-col gap-3" aria-labelledby="server-volumes-title">
        <div>
          <h2 id="server-volumes-title" class="sec-title">{{ 'Volumes' | t }}</h2>
          <p class="sec-desc">
            {{
              'The data applications and databases keep on this server, measured about every ten minutes.'
                | t
            }}
          </p>
        </div>
        <div class="card overflow-x-auto">
          <div class="min-w-[640px]">
            <div [class]="columns + ' grid-table th px-[18px] py-[11px]'">
              <span>{{ 'Volume' | t }}</span
              ><span>{{ 'Size' | t }}</span
              ><span>{{ 'Used by' | t }}</span
              ><span>{{ 'Project' | t }}</span>
            </div>
            @for (r of rows(); track r.volume.id) {
              <div
                [class]="
                  columns +
                  ' grid-table relative border-t border-line2 px-[18px] py-3 text-[12.5px] hover:bg-hover'
                "
              >
                <span class="flex min-w-0 items-center gap-2">
                  <sk-icon name="database" class="shrink-0 text-[15px] text-mute" />
                  @if (r.link) {
                    <a
                      [routerLink]="r.link"
                      [queryParams]="r.params"
                      class="truncate font-mono after:absolute after:inset-0"
                      >{{ r.volume.name }}</a
                    >
                  } @else {
                    <span class="truncate font-mono">{{ r.volume.name }}</span>
                  }
                  @if (r.volume.detachedAt) {
                    <span class="shrink-0 text-dim">{{ 'detached' | t }}</span>
                  }
                </span>
                <span
                  class="flex min-w-0 items-center gap-[7px]"
                  [class.text-dim]="r.use.dim"
                  [style.color]="r.use.color"
                >
                  @if (r.use.color; as color) {
                    <span class="dot shrink-0" [style.background]="color"></span>
                  }
                  <span class="truncate">{{ r.use.t | t: r.use.values }}</span>
                </span>
                @if (r.owner) {
                  <span class="truncate text-fg2">{{ r.owner }}</span>
                } @else {
                  <span class="truncate text-dim">{{ 'nothing any more' | t }}</span>
                }
                <span class="truncate text-fg3"
                  >{{ r.volume.project.name }} · {{ r.volume.environment.name }}</span
                >
              </div>
            }
          </div>
        </div>
        @if (volumes()?.truncated) {
          <div class="note">
            <sk-icon name="info-circle" class="text-mute" />
            <span>{{ 'Only the 200 fullest volumes are listed.' | t }}</span>
          </div>
        }
      </section>
    }
  `,
})
export class ServerVolumes {
  readonly organizationId = input.required<string>();
  /** Null while they are read, or when they cannot be. */
  readonly volumes = input.required<ServerVolumeList | null>();
  protected readonly columns =
    'grid-cols-[minmax(0,1.2fr)_minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1.2fr)]';
  protected readonly rows = computed(() =>
    (this.volumes()?.items ?? []).map((volume) => ({
      volume,
      use: volumeUse(volume),
      owner: volumeOwner(volume),
      link: this.link(volume),
      // A detached one is listed on its environment's page itself.
      params: volume.detachedAt
        ? {}
        : { ...(volume.database ? {} : { tab: 'config' }), section: 'storage' },
    })),
  );

  /** Where it can be acted on: what uses it, or its environment once nothing does. */
  private link(volume: ServerVolume): readonly string[] | null {
    const environment = [
      '/orgs',
      this.organizationId(),
      'projects',
      volume.project.id,
      'environments',
      volume.environment.id,
    ];
    if (volume.detachedAt) return environment;
    if (volume.database) return [...environment, 'databases', volume.database.id];
    return volume.application && [...environment, 'applications', volume.application.id];
  }
}
