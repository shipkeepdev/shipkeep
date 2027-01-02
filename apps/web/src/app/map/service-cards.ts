import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { T } from '../ui/i18n';

import { type MapServer } from './map-api';
import { type Service } from './map-model';
import { type Measure } from './measures';
import { type LossView } from './server-loss-view';
import { ServiceCard } from './service-card';

/** The services of an environment by server: one that runs on two of them is under both. */
@Component({
  selector: 'sk-service-cards',
  imports: [ServiceCard, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @for (group of groups(); track group.id) {
      <section
        class="flex flex-col gap-3"
        [attr.aria-label]="group.title | t: { name: group.name }"
      >
        <h2 class="m-0 flex flex-wrap items-baseline gap-x-2.5 text-[14px] font-medium">
          {{ group.title | t: { name: group.name } }}
          @if (group.down) {
            <span class="text-[12.5px] font-normal text-red">{{ 'does not answer' | t }}</span>
          }
        </h2>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(min(264px,100%),1fr))] gap-3.5">
          @for (service of group.services; track service.id) {
            <sk-service-card
              class="min-h-[134px]"
              [service]="service"
              [measure]="measures().get(service.id)"
              [loss]="loss()?.services?.get(service.id) ?? null"
              [lostServer]="lostServer()"
            />
          }
        </div>
      </section>
    }
  `,
  host: { class: 'flex flex-col gap-6' },
})
export class ServiceCards {
  readonly services = input.required<readonly Service[]>();
  readonly servers = input.required<readonly MapServer[]>();
  readonly measures = input.required<ReadonlyMap<string, Measure>>();
  readonly loss = input<LossView | null>(null);
  readonly lostServer = input<string | null>(null);

  protected readonly groups = computed(() =>
    [
      ...this.servers().map(({ id, name, status }) => ({
        id,
        name,
        title: 'On {name}',
        down: status === 'down',
        services: this.services().filter(({ servers }) => servers.some((one) => one.id === id)),
      })),
      {
        id: '',
        name: '',
        title: 'On no server',
        down: false,
        services: this.services().filter(({ servers }) => servers.length === 0),
      },
    ].filter(({ services }) => services.length > 0),
  );
}
