import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';

import { DatabaseApi } from '../data/database-api';
import { type ApplicationMetrics, DeliveryApi } from '../delivery/delivery-api';

import { REF } from './map.spec-helpers';
import { chartOf, type Measure, measureOf, Measures } from './measures';

const TO = Date.parse('2027-01-01T12:00:00Z') / 1000;
const points = (value: number, { until = TO, from = TO - 3600 } = {}) => {
  const found: { t: number; v: number }[] = [];
  for (let t = from; t <= until; t += 30) found.push({ t, v: value });
  return found;
};
const metrics = (over: Partial<ApplicationMetrics> = {}): ApplicationMetrics =>
  ({
    kept: true,
    from: new Date((TO - 3600) * 1000).toISOString(),
    to: new Date(TO * 1000).toISOString(),
    stepSeconds: 30,
    cpu: [
      { labels: { replica: '1' }, points: points(0.1) },
      { labels: { replica: '2' }, points: points(0.2) },
    ],
    memory: [{ labels: {}, points: points(1024) }],
    requests: [{ labels: {}, points: points(3) }],
    duration: [],
    ...over,
  }) as unknown as ApplicationMetrics;

describe('a measure', () => {
  it('is the sum of the replicas now, and nothing where nothing was measured', () => {
    const { chart, cpu, ...rest } = measureOf(metrics());
    expect(cpu).toBeCloseTo(0.3);
    expect(rest).toEqual({ memory: 1024, rate: 3, seconds: null });
    expect(chart?.line).toMatch(/^M0\.0 [\d.]+ C/);
  });

  it('is not what was measured minutes ago', () => {
    const old = [{ labels: {}, points: points(0.4, { until: TO - 300 }) }];
    expect(measureOf(metrics({ cpu: old, memory: old, requests: old }))).toMatchObject({
      cpu: null,
      memory: null,
      rate: null,
    });
  });

  it('draws an idle service flat at the bottom, and a hole where nothing was measured', () => {
    const idle = chartOf(Array.from({ length: 20 }, () => 0.0004));
    expect(idle?.line.startsWith('M0.0 99.2')).toBe(true);
    const hole = chartOf([0.1, 0.1, null, 0.2, 0.2]);
    expect(hole?.line.match(/M/g)).toHaveLength(2);
    expect(hole?.area.match(/Z/g)).toHaveLength(2);
    expect(chartOf([])).toBeNull();
    expect(chartOf([null, 0.1, null])).toBeNull();
    expect(chartOf([0.1, null, 0.1])).toBeNull();
  });
});

describe('measuring the services of an environment', () => {
  const service = (id: string, kind: 'application' | 'database' = 'application') => ({ id, kind });
  let applications: ReturnType<typeof vi.fn<() => Promise<ApplicationMetrics>>>;
  let databases: typeof applications;
  let got: Map<string, Measure>;

  beforeEach(() => {
    vi.useFakeTimers();
    got = new Map();
    applications = vi.fn(() => Promise.resolve(metrics()));
    databases = vi.fn(() => Promise.resolve(metrics()));
    TestBed.configureTestingModule({
      providers: [
        { provide: DeliveryApi, useValue: { metrics: applications } },
        { provide: DatabaseApi, useValue: { databaseMetrics: databases } },
      ],
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const follow = (services: Parameters<Measures['follow']>[1]) =>
    TestBed.inject(Measures).follow(REF, services, (id, measure) => got.set(id, measure));

  it('asks a few at a time, each kind where it is measured, and again every minute', async () => {
    const answers: (() => void)[] = [];
    const late = (): Promise<ApplicationMetrics> =>
      new Promise((resolve) => {
        answers.push(() => {
          resolve(metrics());
        });
      });
    applications.mockImplementation(late);
    const stop = follow([
      service('db', 'database'),
      ...'abcdef'.split('').map((id) => service(id)),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(databases).toHaveBeenCalledExactlyOnceWith(REF, 'db', '1h');
    expect(applications).toHaveBeenCalledTimes(4);
    // A round that lasts is not joined by another one.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(applications).toHaveBeenCalledTimes(4);
    while (answers.length) {
      answers.shift()?.();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect([...got.keys()].sort()).toEqual(['a', 'b', 'c', 'd', 'db', 'e', 'f']);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(databases).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(databases).toHaveBeenCalledTimes(2);
  });

  it('gives nothing once it is stopped, and keeps the last measure of what fails', async () => {
    follow([service('a')]);
    await vi.advanceTimersByTimeAsync(0);
    const before = got.get('a');
    expect(before).toBeDefined();
    applications.mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(got.get('a')).toBe(before);
    applications.mockResolvedValue(metrics());
    got.clear();
    follow([service('b')])();
    await vi.advanceTimersByTimeAsync(0);
    expect(got.has('b')).toBe(false);
  });

  it('asks no more where no metrics are kept', async () => {
    applications.mockResolvedValue(metrics({ kept: false }));
    follow('abcdefgh'.split('').map((id) => service(id)));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(applications.mock.calls.length).toBeLessThanOrEqual(4);
    expect(got.size).toBe(0);
  });

  it('asks nothing while nobody looks', async () => {
    const hidden = vi.spyOn(TestBed.inject(DOCUMENT), 'hidden', 'get').mockReturnValue(true);
    const stop = follow([service('a')]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(applications).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(applications).toHaveBeenCalledTimes(1);
    stop();
  });
});
