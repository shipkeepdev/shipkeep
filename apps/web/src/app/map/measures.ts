import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';

import { DatabaseApi } from '../data/database-api';
import {
  type ApplicationMetrics,
  DeliveryApi,
  type EnvironmentRef,
} from '../delivery/delivery-api';
import { type MetricPoint, sumSeries } from '../delivery/metric-chart';

import { type Service } from './map-model';

/** What a card shows of the last hour of a service. Null: not measured, never zero. */
export interface Measure {
  /** In cores. */
  readonly cpu: number | null;
  /** In bytes. */
  readonly memory: number | null;
  /** Requests a second, and the mean time of an answer in seconds. */
  readonly rate: number | null;
  readonly seconds: number | null;
  /** The CPU over the hour, in a 100 × 100 box. */
  readonly chart: { readonly line: string; readonly area: string } | null;
}

type Series = ApplicationMetrics['cpu'];
type Metrics = Pick<ApplicationMetrics, 'kept' | 'from' | 'to' | 'stepSeconds' | 'cpu' | 'memory'> &
  Partial<Pick<ApplicationMetrics, 'requests' | 'duration'>>;

/** The points a chart this small can show: each is the mean of three minutes. */
const SHOWN = 20;
/** The least that fills a chart, in cores: an idle service is flat, whatever its noise. */
const LEAST_TOP = 0.05;

/** The value now: the latest one, unless nothing was measured for a few steps. */
function current(series: Series, to: number, step: number): number | null {
  const last = sumSeries(series).at(-1);
  return last && to - last.t <= 4 * step ? last.v : null;
}

/** The means of each part of the hour, null where nothing was measured. */
function means(points: readonly MetricPoint[], from: number, to: number): (number | null)[] {
  const parts = Array.from({ length: SHOWN }, () => ({ sum: 0, n: 0 }));
  for (const { t, v } of points) {
    const part = parts.at(Math.min(SHOWN - 1, Math.floor(((t - from) / (to - from)) * SHOWN)));
    if (!part || t < from) continue;
    part.sum += v;
    part.n++;
  }
  return parts.map(({ sum, n }) => (n ? sum / n : null));
}

/** A smooth line and what is under it, in one piece for each stretch that was measured. */
export function chartOf(values: readonly (number | null)[]): Measure['chart'] {
  const known = values.filter((value) => value !== null);
  if (known.length < 2) return null;
  const top = Math.max(LEAST_TOP, Math.max(...known) * 1.3);
  const at = (value: number, index: number) => ({
    x: (index / (values.length - 1)) * 100,
    y: 100 - (value / top) * 100,
  });
  const runs: { x: number; y: number }[][] = [[]];
  values.forEach((value, index) => {
    if (value === null) runs.push([]);
    else runs.at(-1)?.push(at(value, index));
  });
  const n = (value: number) => value.toFixed(1);
  const drawn = runs
    .filter((run) => run.length > 1)
    .map((run) => {
      const line = run.slice(1).reduce(
        (path, { x, y }, index) => {
          const before = run[index];
          const middle = n((before.x + x) / 2);
          return `${path} C${middle} ${n(before.y)} ${middle} ${n(y)} ${n(x)} ${n(y)}`;
        },
        `M${n(run[0].x)} ${n(run[0].y)}`,
      );
      const end = run.at(-1)?.x ?? 0;
      return { line, area: `${line} L${n(end)} 100 L${n(run[0].x)} 100 Z` };
    });
  if (!drawn.length) return null;
  return {
    line: drawn.map(({ line }) => line).join(' '),
    area: drawn.map(({ area }) => area).join(' '),
  };
}

export function measureOf(metrics: Metrics): Measure {
  const [from, to] = [Date.parse(metrics.from) / 1000, Date.parse(metrics.to) / 1000];
  const now = (series: Series | undefined) =>
    series ? current(series, to, metrics.stepSeconds) : null;
  return {
    cpu: now(metrics.cpu),
    memory: now(metrics.memory),
    rate: now(metrics.requests),
    seconds: now(metrics.duration),
    chart: to > from ? chartOf(means(sumSeries(metrics.cpu), from, to)) : null,
  };
}

const AT_ONCE = 4;
const EVERY_MS = 60_000;

/**
 * Measures the services of an environment, a few at a time, and again every minute while someone
 * looks at the page. What fails keeps its last measure until the next round.
 */
@Injectable({ providedIn: 'root' })
export class Measures {
  private readonly applications = inject(DeliveryApi);
  private readonly databases = inject(DatabaseApi);
  private readonly document = inject(DOCUMENT);

  /** Gives each measure as it comes, until the function it returns is called. */
  follow(
    environment: EnvironmentRef,
    services: readonly Pick<Service, 'id' | 'kind'>[],
    measured: (id: string, measure: Measure) => void,
  ): () => void {
    let stopped = false;
    let measuring = false;
    const read = async ({ id, kind }: Pick<Service, 'id' | 'kind'>): Promise<void> => {
      const asked: Promise<Metrics> =
        kind === 'application'
          ? this.applications.metrics(environment, id, '1h')
          : this.databases.databaseMetrics(environment, id, '1h');
      const metrics = await asked.catch(() => null);
      if (stopped || !metrics) return;
      // An installation that keeps no metrics will keep none next minute.
      if (metrics.kept) measured(id, measureOf(metrics));
      else stop();
    };
    const round = async (): Promise<void> => {
      if (measuring || this.document.hidden) return;
      measuring = true;
      const left = [...services];
      const next = async (): Promise<void> => {
        for (let one = left.shift(); one && !stopped; one = left.shift()) await read(one);
      };
      await Promise.all(Array.from({ length: AT_ONCE }, next));
      measuring = false;
    };
    const again = () => void round();
    const timer = setInterval(again, EVERY_MS);
    const stop = () => {
      stopped = true;
      clearInterval(timer);
    };
    again();
    return stop;
  }
}
