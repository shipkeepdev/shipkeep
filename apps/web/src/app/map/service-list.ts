import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import { AMBER, type Status } from '../dashboard/format';
import { ago } from '../data/backup-view';
import { Icon } from '../shell/icon';
import { Brand } from '../ui/brand';
import { I18n, T } from '../ui/i18n';
import { PulseTrace } from '../ui/pulse';
import { ScrollRegion } from '../ui/scroll-region';

import { type Service } from './map-model';
import { type Measure } from './measures';
import { type LossView } from './server-loss-view';
import { cpuText } from './service-card';

/** The services of an environment line by line, with everything the map shows, in words. */
@Component({
  selector: 'sk-service-list',
  imports: [Brand, Icon, PulseTrace, RouterLink, ScrollRegion, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="card overflow-x-auto" [skScrollRegion]="'Resources' | t">
      <div class="min-w-[1060px]" role="table" [attr.aria-label]="'Resources' | t">
        <div [class]="columns + ' grid-table th px-[18px] py-[11px]'" role="row">
          @for (title of titles; track title; let index = $index) {
            <span role="columnheader" [class.text-right]="index >= firstFigure">{{
              title | t
            }}</span>
          }
        </div>
        @for (row of rows(); track row.service.id) {
          <div
            [class]="
              columns +
              ' relative grid-table border-t border-line2 px-[18px] py-3 text-[12.5px] text-fg3 hover:bg-[#0a0a0b]'
            "
            role="row"
          >
            <span class="flex min-w-0 items-center gap-2.5 text-fg" role="cell">
              @if (row.service.brand; as brand) {
                <sk-brand [name]="brand" class="size-4" />
              } @else {
                <sk-icon name="box" class="text-[16px] text-mute" />
              }
              <a [routerLink]="row.service.link" class="truncate after:absolute after:inset-0">{{
                row.service.name
              }}</a></span
            >
            <span role="cell">{{
              (row.service.kind === 'application' ? 'Application' : 'Database') | t
            }}</span>
            <span class="truncate" role="cell" [title]="row.service.source">{{
              row.service.source
            }}</span>
            <span class="flex min-w-0 flex-col" role="cell">
              <span class="flex items-center gap-[7px]" [style.color]="row.status.color"
                ><sk-pulse [status]="row.status" column />{{ row.status.label | t }}</span
              >
              @if (row.service.last; as last) {
                <span class="truncate pl-[49px] text-[11.5px]" [style.color]="amber">{{
                  last | t
                }}</span>
              }
            </span>
            <span class="truncate" role="cell" [title]="row.uses">{{ row.uses || '—' }}</span>
            <span class="truncate font-mono text-[11.5px]" role="cell">{{
              row.servers || '—'
            }}</span>
            <span class="text-right" role="cell">{{ row.memory }}</span>
            <span class="text-right" role="cell">{{ row.cpu }}</span>
            <span class="text-right" role="cell">{{
              row.deployed ? (row.deployed.t | t: row.deployed.values) : '—'
            }}</span>
          </div>
        }
      </div>
    </div>
  `,
})
export class ServiceList {
  private readonly i18n = inject(I18n);
  readonly services = input.required<readonly Service[]>();
  readonly measures = input.required<ReadonlyMap<string, Measure>>();
  readonly loss = input<LossView | null>(null);
  protected readonly amber = AMBER;
  protected readonly columns =
    'grid-cols-[minmax(0,1.3fr)_minmax(0,0.75fr)_minmax(0,1.45fr)_minmax(0,1.6fr)_minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,0.7fr)_minmax(0,0.5fr)_minmax(0,0.8fr)]';
  protected readonly titles = [
    'Name',
    'Type',
    'Source',
    'State',
    'Uses',
    'Servers',
    'Memory',
    'CPU',
    'Deployed',
  ];
  /** From there, columns of figures. */
  protected readonly firstFigure = this.titles.indexOf('Memory');
  protected readonly rows = computed(() =>
    this.services().map((service) => {
      const loss = this.loss()?.services.get(service.id);
      const measure = loss?.stops ? undefined : this.measures().get(service.id);
      const { memory = null, cpu = null } = measure ?? {};
      const status: Status = loss?.status ?? service.status;
      return {
        service,
        status,
        uses: service.uses.map(({ name }) => name).join(', '),
        servers: service.servers.map(({ name }) => name).join(', '),
        memory: memory === null ? '—' : this.i18n.size(memory),
        cpu: cpu === null ? '—' : cpuText(cpu, this.i18n),
        deployed: service.deployedAt ? ago(service.deployedAt) : null,
      };
    }),
  );
}
