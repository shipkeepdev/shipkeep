import { ChangeDetectionStrategy, Component, effect, inject, input, signal } from '@angular/core';

import { type EnvironmentRef, type MetricsRange } from '../delivery/delivery-api';
import { MetricChart } from '../delivery/metric-chart';
import { size } from '../delivery/volume-view';
import { I18n, T } from '../ui/i18n';

import { DatabaseApi, type DatabaseMetrics } from './database-api';

/** As the agents sample. */
const REFRESH_MS = 30_000;

/** CPU and memory of a database's container (ADR 0024), read while the section is open. */
@Component({
  selector: 'sk-database-metrics',
  imports: [MetricChart, T],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex min-w-0 flex-col gap-3' },
  template: `
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-[12.5px] text-mute">
        {{ 'Measured by the agents every 30 seconds, kept for 30 days.' | t }}
      </p>
      <div class="seg" role="group" [attr.aria-label]="'Period' | t">
        @for (r of ranges; track r) {
          <button
            type="button"
            class="font-mono"
            [attr.aria-pressed]="range() === r"
            (click)="range.set(r)"
          >
            {{ r }}
          </button>
        }
      </div>
    </div>
    @if (failed()) {
      <p class="card px-[18px] py-4 text-[13px] text-mute" role="status">
        {{ 'Metrics could not be read. They are tried again in 30 seconds.' | t }}
      </p>
    } @else if (metrics(); as m) {
      @if (m.kept) {
        <div class="grid gap-3.5 md:grid-cols-2">
          <sk-metric-chart
            label="CPU"
            unit="cores"
            [points]="m.cpu[0]?.points ?? []"
            [max]="cores()"
            [caption]="i18n.t('of {total}', { total: cores() + ' CPU' })"
            [from]="seconds(m.from)"
            [to]="seconds(m.to)"
            [step]="m.stepSeconds"
          />
          <sk-metric-chart
            label="Memory"
            unit="bytes"
            [points]="m.memory[0]?.points ?? []"
            [max]="memory()"
            [caption]="i18n.t('of {total}', { total: size(memory()) })"
            [from]="seconds(m.from)"
            [to]="seconds(m.to)"
            [step]="m.stepSeconds"
          />
        </div>
      } @else {
        <p class="card px-[18px] py-4 text-[13px] text-mute" role="status">
          {{ 'This installation keeps no metrics: its control plane has no metrics store.' | t }}
        </p>
      }
    } @else {
      <p class="text-[12.5px] text-mute" role="status">{{ 'Loading…' | t }}</p>
    }
  `,
})
export class DatabaseMetricsPanel {
  private readonly api = inject(DatabaseApi);
  readonly environment = input.required<EnvironmentRef>();
  readonly databaseId = input.required<string>();
  /** Its limits, the top of each scale. */
  readonly cores = input.required<number>();
  readonly memory = input.required<number>();
  protected readonly i18n = inject(I18n);
  protected readonly size = size;
  protected readonly ranges: readonly MetricsRange[] = ['1h', '24h', '7d'];
  protected readonly range = signal<MetricsRange>('1h');
  protected readonly metrics = signal<DatabaseMetrics | null>(null);
  protected readonly failed = signal(false);

  constructor() {
    effect((onCleanup) => {
      const [environment, databaseId, range] = [
        this.environment(),
        this.databaseId(),
        this.range(),
      ];
      let stale = false;
      const read = async () => {
        try {
          const answer = await this.api.databaseMetrics(environment, databaseId, range);
          if (stale) return;
          this.metrics.set(answer);
          this.failed.set(false);
        } catch {
          if (!stale) this.failed.set(true);
        }
      };
      this.metrics.set(null);
      void read();
      const timer = setInterval(() => void read(), REFRESH_MS);
      onCleanup(() => {
        stale = true;
        clearInterval(timer);
      });
    });
  }

  protected seconds(at: string): number {
    return Math.floor(Date.parse(at) / 1000);
  }
}
