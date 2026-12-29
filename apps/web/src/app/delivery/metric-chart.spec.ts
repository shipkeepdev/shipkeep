import { TestBed } from '@angular/core/testing';

import { I18n } from '../ui/i18n';

import {
  formatMetric,
  isolatedPoints,
  linePath,
  MetricChart,
  scaleTop,
  sumSeries,
} from './metric-chart';

describe('formatMetric', () => {
  let i18n: I18n;
  beforeEach(() => {
    i18n = TestBed.inject(I18n);
    i18n.use('en');
  });
  afterEach(() => {
    localStorage.removeItem('shipkeep-lang');
  });

  it('writes each unit as the charts show it', () => {
    expect(formatMetric(0.042, 'cores', i18n)).toBe('42 mCPU');
    expect(formatMetric(1.5, 'cores', i18n)).toBe('1.50 CPU');
    expect(formatMetric(256 * 1024 ** 2, 'bytes', i18n)).toBe('256 MiB');
    expect(formatMetric(0, 'bytes', i18n)).toBe('0 MiB');
    expect(formatMetric(3.25, 'perSecond', i18n)).toBe('3.3/s');
    expect(formatMetric(42.4, 'perSecond', i18n)).toBe('42/s');
    expect(formatMetric(0.0123, 'seconds', i18n)).toBe('12 ms');
    expect(formatMetric(0.0006, 'seconds', i18n)).toBe('0.6 ms');
    expect(formatMetric(1.5, 'seconds', i18n)).toBe('1.50 s');
    expect(formatMetric(1.5 * 1024 ** 3, 'bytes', i18n)).toBe('1.5 GiB');
    expect(formatMetric(12 * 1024 ** 3, 'bytes', i18n)).toBe('12 GiB');
    expect(formatMetric(512, 'bytesPerSecond', i18n)).toBe('512 B/s');
    expect(formatMetric(1536, 'bytesPerSecond', i18n)).toBe('1.5 KiB/s');
    expect(formatMetric(40 * 1024 ** 2, 'bytesPerSecond', i18n)).toBe('40 MiB/s');
  });

  it('writes numbers and units in the interface language', () => {
    i18n.use('fr');
    expect(formatMetric(0.0006, 'seconds', i18n)).toBe('0,6 ms');
    expect(formatMetric(1.5, 'cores', i18n)).toBe('1,50 CPU');
    expect(formatMetric(3.25, 'perSecond', i18n)).toBe('3,3/s');
    expect(formatMetric(1.5 * 1024 ** 3, 'bytes', i18n)).toBe('1,5 Gio');
    expect(formatMetric(256 * 1024 ** 2, 'bytes', i18n)).toBe('256 Mio');
    expect(formatMetric(1536, 'bytesPerSecond', i18n)).toBe('1,5 Kio/s');
    expect(formatMetric(512, 'bytesPerSecond', i18n)).toBe('512 o/s');
  });
});

describe('sumSeries', () => {
  it('adds series point by point, in time order, keeping times only one has', () => {
    expect(
      sumSeries([
        {
          points: [
            { t: 60, v: 1 },
            { t: 30, v: 2 },
          ],
        },
        {
          points: [
            { t: 30, v: 3 },
            { t: 90, v: 4 },
          ],
        },
      ]),
    ).toEqual([
      { t: 30, v: 5 },
      { t: 60, v: 1 },
      { t: 90, v: 4 },
    ]);
    expect(sumSeries([])).toEqual([]);
  });
});

describe('scaleTop', () => {
  it('is the largest value of every series, or 1 when nothing is above zero', () => {
    expect(scaleTop([[{ t: 0, v: 2 }], [{ t: 0, v: 7 }]])).toBe(7);
    expect(scaleTop([[{ t: 0, v: 0 }], []])).toBe(1);
    expect(scaleTop([])).toBe(1);
  });
});

describe('linePath', () => {
  it('draws the period left to right and the values bottom to top', () => {
    expect(
      linePath(
        [
          { t: 0, v: 0 },
          { t: 30, v: 5 },
          { t: 60, v: 10 },
        ],
        0,
        60,
        10,
        30,
      ),
    ).toBe('M0.00 100.00 L50.00 50.00 L100.00 0.00');
  });

  it('breaks the line over a gap of more than two steps, and clips values above the top', () => {
    expect(
      linePath(
        [
          { t: 0, v: 20 },
          { t: 30, v: 0 },
          { t: 120, v: 0 },
        ],
        0,
        120,
        10,
        30,
      ),
    ).toBe('M0.00 0.00 L25.00 100.00 M100.00 100.00');
  });

  it('keeps a gap equal to twice the step connected and breaks a wider gap', () => {
    expect(
      linePath(
        [
          { t: 0, v: 5 },
          { t: 60, v: 10 },
          { t: 121, v: 5 },
        ],
        0,
        121,
        10,
        30,
      ),
    ).toBe('M0.00 50.00 L49.59 0.00 M100.00 50.00');
  });

  it('draws nothing for no points, and survives an empty period', () => {
    expect(linePath([], 0, 60, 1, 30)).toBe('');
    expect(linePath([{ t: 5, v: 1 }], 5, 5, 1, 30)).toBe('M0.00 0.00');
  });
});

describe('isolatedPoints', () => {
  it('returns coordinates only for samples without a neighbor within two steps', () => {
    expect(isolatedPoints([], 0, 60, 10, 30)).toEqual([]);
    expect(isolatedPoints([{ t: 5, v: 1 }], 5, 5, 1, 30)).toEqual([{ x: 0, y: 0 }]);
    expect(
      isolatedPoints(
        [
          { t: 0, v: 5 },
          { t: 60, v: 10 },
        ],
        0,
        60,
        10,
        30,
      ),
    ).toEqual([]);
    expect(
      isolatedPoints(
        [
          { t: 0, v: 20 },
          { t: 30, v: 0 },
          { t: 120, v: 5 },
          { t: 210, v: 0 },
        ],
        0,
        240,
        10,
        30,
      ),
    ).toEqual([
      { x: 50, y: 50 },
      { x: 87.5, y: 100 },
    ]);
  });
});

describe('MetricChart', () => {
  const render = (
    points: { t: number; v: number }[],
    secondary: { t: number; v: number }[] = [],
    options: {
      errors?: { t: number; v: number }[];
      max?: number | null;
      from?: number;
      to?: number;
      step?: number;
    } = {},
  ) => {
    const fixture = TestBed.createComponent(MetricChart);
    for (const [name, value] of Object.entries({
      label: 'Network in · out dashed',
      unit: 'bytesPerSecond',
      points,
      secondary,
      errors: options.errors ?? [],
      max: options.max ?? null,
      from: options.from ?? 0,
      to: options.to ?? 60,
      step: options.step ?? 30,
    }))
      fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  const markers = (host: HTMLElement) =>
    [...host.querySelectorAll<HTMLElement>('[data-metric-marker]')].map((el) => ({
      left: Number.parseFloat(el.style.left),
      top: Number.parseFloat(el.style.top),
    }));

  it('draws a series that only the second line has, and is empty only when both are', () => {
    const outOnly = render(
      [],
      [
        { t: 0, v: 10 },
        { t: 30, v: 20 },
      ],
    );
    expect(outOnly.textContent).not.toContain('No data for this period yet.');
    expect(outOnly.querySelectorAll('svg path')).toHaveLength(2);
    expect(markers(outOnly)).toEqual([]);
    const empty = render([], []);
    expect(empty.textContent).toContain('No data for this period yet.');
    expect(markers(empty)).toEqual([]);
  });

  it('marks a single zero measurement on the baseline instead of leaving the chart blank', () => {
    const host = render([{ t: 30, v: 0 }]);
    expect(host.textContent).not.toContain('No data for this period yet.');
    expect(host.querySelector('svg path')?.getAttribute('d')).toBe('M50.00 100.00');
    expect(markers(host)).toEqual([{ left: 50, top: 100 }]);
  });

  it('scales an isolated marker with a fixed maximum and clips values above it', () => {
    const scaled = render([{ t: 30, v: 25 }], [], { max: 100 });
    expect(markers(scaled)).toEqual([{ left: 50, top: 75 }]);

    const clipped = render([{ t: 30, v: 150 }], [], { max: 100 });
    expect(markers(clipped)).toEqual([{ left: 50, top: 0 }]);
  });

  it('marks only a sample between long gaps, not connected neighbors', () => {
    const host = render(
      [
        { t: 0, v: 2 },
        { t: 30, v: 4 },
        { t: 120, v: 6 },
        { t: 210, v: 8 },
        { t: 240, v: 10 },
      ],
      [],
      { from: 0, to: 240, step: 30 },
    );
    expect(host.querySelector('svg path')?.getAttribute('d')).toBe(
      'M0.00 80.00 L12.50 60.00 M50.00 40.00 M87.50 20.00 L100.00 0.00',
    );
    expect(markers(host)).toEqual([{ left: 50, top: 40 }]);
  });

  it('adds no markers to a continuous series or across a gap equal to twice the step', () => {
    const continuous = render([
      { t: 0, v: 2 },
      { t: 30, v: 5 },
      { t: 60, v: 10 },
    ]);
    expect(markers(continuous)).toEqual([]);

    const twoSteps = render([
      { t: 0, v: 5 },
      { t: 60, v: 10 },
    ]);
    expect(twoSteps.querySelector('svg path')?.getAttribute('d')).toBe('M0.00 50.00 L100.00 0.00');
    expect(markers(twoSteps)).toEqual([]);
  });

  it('preserves secondary and error paths alongside an isolated primary sample', () => {
    const host = render(
      [{ t: 30, v: 5 }],
      [
        { t: 0, v: 10 },
        { t: 60, v: 10 },
      ],
      {
        errors: [
          { t: 0, v: 2 },
          { t: 60, v: 4 },
        ],
      },
    );
    expect(host.querySelectorAll('svg path')).toHaveLength(3);
    expect(markers(host)).toEqual([{ left: 50, top: 50 }]);
  });
});
