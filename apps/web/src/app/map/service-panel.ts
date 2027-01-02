import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { RouterLink } from '@angular/router';

import { ago } from '../data/backup-view';
import { Icon } from '../shell/icon';
import { Count, T } from '../ui/i18n';

import { type Neighbour, type Service } from './map-model';

/** The four ways a card goes, by the turn of the one arrow of the design. */
const DIRECTIONS = [
  { label: 'Move left', turn: -90, by: [-1, 0] },
  { label: 'Move up', turn: 0, by: [0, -1] },
  { label: 'Move down', turn: 180, by: [0, 1] },
  { label: 'Move right', turn: 90, by: [1, 0] },
] as const;

/** What the map says of the service picked on it, in words, and where to go from there. */
@Component({
  selector: 'sk-service-panel',
  imports: [Count, Icon, RouterLink, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="max-w-[260px] min-w-0">
      <h2 class="m-0 truncate text-[16px] font-medium">{{ service().name }}</h2>
      <p class="mt-[3px] text-[12.5px] break-words text-fg3">
        {{ service().source }}
        @if (deployed(); as at) {
          · {{ 'deployed {ago}' | t: { ago: (at.t | t: at.values) } }}
        }
      </p>
    </div>
    <dl class="m-0 flex flex-[1_1_420px] flex-wrap gap-x-9 gap-y-4">
      @for (side of sides(); track side.title) {
        <div>
          <dt class="mb-1.5 text-[12px] text-mute">{{ side.title | t }}</dt>
          @for (one of side.neighbours; track one.id) {
            <dd class="m-0 text-[13px] leading-5">
              {{ one.name }}
              <span class="font-mono text-[11.5px] text-mute">{{ one.variables.join(' ') }}</span>
            </dd>
          }
        </div>
      }
      @if (service().addresses.length) {
        <div>
          <dt class="mb-1.5 text-[12px] text-mute">{{ 'Addresses' | t }}</dt>
          @for (address of service().addresses; track address.hostname) {
            <dd class="m-0 text-[13px] leading-5">
              <a
                class="hover:underline"
                [href]="address.url"
                target="_blank"
                rel="noopener noreferrer"
                >{{ address.hostname }}</a
              >
            </dd>
          }
        </div>
      }
      <div>
        <dt class="mb-1.5 text-[12px] text-mute">{{ 'Runs on' | t }}</dt>
        @for (server of service().servers; track server.id) {
          <dd class="m-0 text-[13px] leading-5">
            {{ server.name }}
            @if (service().kind === 'application') {
              <span class="text-[11.5px] text-mute">{{
                server.replicas | count: '{n} replica' : '{n} replicas'
              }}</span>
            }
          </dd>
        } @empty {
          <dd class="m-0 text-[13px] leading-5 text-mute">{{ 'no server' | t }}</dd>
        }
      </div>
      @if (service().volumes.length) {
        <div>
          <dt class="mb-1.5 text-[12px] text-mute">{{ 'Volumes' | t }}</dt>
          @for (volume of service().volumes; track volume.id) {
            <dd class="m-0 text-[13px] leading-5">
              {{ volume.name }}
              <span class="text-[11.5px] text-mute" [style.color]="volume.kept.color">{{
                volume.kept.text.t | t: volume.kept.text.values
              }}</span>
            </dd>
          }
        </div>
      }
    </dl>
    <div class="flex flex-wrap gap-2">
      <div class="seg" role="group" [attr.aria-label]="'Move the card' | t" [hidden]="!moving()">
        @for (direction of directions; track direction.label) {
          <button
            type="button"
            class="grid min-h-7 min-w-7 place-items-center"
            [attr.aria-label]="direction.label | t"
            (click)="step.emit(direction.by)"
          >
            <sk-icon
              name="arrow-up"
              class="text-[14px] text-fg2"
              [style.rotate]="direction.turn + 'deg'"
            />
          </button>
        }
      </div>
      <button
        type="button"
        class="btn"
        [attr.aria-expanded]="moving()"
        (click)="moving.set(!moving())"
      >
        {{ 'Move' | t }}
      </button>
      @for (page of pages(); track page.label) {
        <a class="btn" [routerLink]="service().link" [queryParams]="page.query">{{
          page.label | t
        }}</a>
      }
      <a class="btn btn-primary" [routerLink]="service().link">{{ 'Open' | t }}</a>
    </div>
  `,
  host: {
    class:
      'flex flex-wrap items-start justify-between gap-x-8 gap-y-5 border-t border-line bg-[#0a0a0b] p-5',
  },
})
export class ServicePanel {
  readonly service = input.required<Service>();
  readonly step = output<readonly [number, number]>();
  protected readonly moving = signal(false);
  protected readonly directions = DIRECTIONS;
  protected readonly deployed = computed(() => {
    const at = this.service().deployedAt;
    return at ? ago(at) : null;
  });
  protected readonly sides = computed(
    (): readonly { readonly title: string; readonly neighbours: readonly Neighbour[] }[] =>
      [
        { title: 'Uses', neighbours: this.service().uses },
        { title: 'Used by', neighbours: this.service().usedBy },
      ].filter(({ neighbours }) => neighbours.length > 0),
  );
  /** An application has tabs, and a database has sections. */
  protected readonly pages = computed(() => {
    const key = this.service().kind === 'application' ? 'tab' : 'section';
    return [
      { label: 'Logs', query: { [key]: 'logs' } },
      { label: 'Metrics', query: { [key]: 'metrics' } },
    ];
  });
}
