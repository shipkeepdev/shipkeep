import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { RED } from '../dashboard/format';

import { CARD, LANES, NAMES, ordered, rails } from './map-layout';
import { type Service } from './map-model';
import { type Measure } from './measures';
import { type LossView } from './server-loss-view';
import { ServiceCard } from './service-card';

const GAP = 14;
/** Between two groups that nothing links. */
const APART = 30;
const LANE = 11;
const TURN = 6;
/** One more line of addresses, and what is around them. */
const ADDRESS = { line: 21, around: 20 };

/**
 * The map on a phone: one column of cards, each with its addresses, and beside them a line from
 * what is used to all that use it. The heights are known, so nothing is measured in the page.
 */
@Component({
  selector: 'sk-map-rails',
  imports: [ServiceCard],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="relative" [style.height.px]="height()">
      <svg
        class="pointer-events-none absolute inset-y-0 left-0"
        [attr.width]="gutter()"
        [attr.height]="height()"
        aria-hidden="true"
        fill="none"
        stroke-width="1.5"
      >
        @for (line of lines(); track line.id) {
          <g [attr.stroke]="line.broken ? red : '#5a5a63'" [attr.opacity]="line.dim ? 0.35 : 1">
            <path [attr.d]="line.path" [attr.stroke-dasharray]="line.broken ? '4 5' : null" />
            @for (y of line.ends; track $index) {
              <circle
                [attr.cx]="gutter() - 3"
                [attr.cy]="y"
                r="3"
                stroke="none"
                [attr.fill]="line.broken ? red : '#5a5a63'"
              />
            }
          </g>
        }
      </svg>
      @for (row of rows(); track row.service.id) {
        <sk-service-card
          class="absolute! right-0"
          [class.brightness-50]="row.dim"
          [style.left.px]="gutter()"
          [style.top.px]="row.y"
          [style.height.px]="row.h"
          [service]="row.service"
          [measure]="measures().get(row.service.id)"
          [loss]="loss()?.services?.get(row.service.id) ?? null"
          [lostServer]="lostServer()"
          addressed
        />
      }
    </div>
  `,
  host: { class: 'block' },
})
export class MapRails {
  readonly services = input.required<readonly Service[]>();
  readonly measures = input.required<ReadonlyMap<string, Measure>>();
  readonly loss = input<LossView | null>(null);
  readonly lostServer = input<string | null>(null);
  protected readonly red = RED;

  private readonly groups = computed(() => {
    const byId = new Map(this.services().map((one) => [one.id, one]));
    return ordered(this.services()).map((group) => group.flatMap(({ id }) => byId.get(id) ?? []));
  });
  private readonly drawn = computed(() => rails(this.groups().flat()));
  private readonly lanes = computed(() => Math.max(0, ...this.drawn().map(({ lane }) => lane + 1)));
  /** The lines never take more of the screen than four of them do. */
  private readonly apart = computed(() => (LANE * LANES) / Math.max(LANES, this.lanes()));
  protected readonly gutter = computed(() =>
    this.lanes() ? this.lanes() * this.apart() + TURN + 4 : 0,
  );
  protected readonly rows = computed(() => {
    let y = 0;
    return this.groups().flatMap((group, index) => {
      if (index > 0) y += APART - GAP;
      return group.map((service) => {
        const names = Math.min(service.addresses.length, NAMES + 1);
        const top = names ? names * ADDRESS.line + ADDRESS.around - 4 : 0;
        const h = CARD[service.kind].h + top;
        const row = {
          service,
          y,
          h,
          middle: y + top + (h - top) / 2,
          dim: this.dimmed(service.id),
        };
        y += h + GAP;
        return row;
      });
    });
  });
  protected readonly height = computed(() => {
    const last = this.rows().at(-1);
    return last ? last.y + last.h : 0;
  });
  protected readonly lines = computed(() => {
    const rows = new Map(this.rows().map((row) => [row.service.id, row]));
    const right = this.gutter() - 3;
    const loss = this.loss();
    return this.drawn().map(({ id, lane, ends }) => {
      const x = this.gutter() - TURN - 4 - lane * this.apart();
      const ys = ends
        .map((end) => (rows.get(end.id)?.middle ?? 0) + end.offset)
        .sort((a, b) => a - b);
      const [top, bottom] = [ys[0], ys[ys.length - 1]];
      const s = String;
      const between = ys.slice(1, -1).map((y) => `M${s(x)} ${s(y)}H${s(right)}`);
      const outline = `M${s(right)} ${s(top)}H${s(x + TURN)}Q${s(x)} ${s(top)} ${s(x)} ${s(top + TURN)}V${s(bottom - TURN)}Q${s(x)} ${s(bottom)} ${s(x + TURN)} ${s(bottom)}H${s(right)}`;
      return {
        id,
        ends: ys,
        path: [outline, ...between].join(''),
        broken: loss
          ? (loss.services.get(id)?.stops ?? false)
          : rows.get(id)?.service.health === 'down',
        dim: this.dimmed(id),
      };
    });
  });
  private readonly dimmed = (id: string): boolean => {
    const loss = this.loss();
    return loss !== null && !loss.services.get(id)?.touched;
  };
}
