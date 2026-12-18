import { randomUUID } from 'node:crypto';

import { victoriaLogs } from '../../testing/victoria-logs';
import { victoriaMetrics } from '../../testing/victoria-metrics';

import { logTime, type LogRecord } from './domain/logs';
import { VictoriaEraser } from './infrastructure/victoria-eraser';
import { VictoriaLogsStore } from './infrastructure/victoria-logs.store';
import { VictoriaMetricsStore } from './infrastructure/victoria-metrics.store';

// Organizations of their own on each run: a store given by URL may hold others.
const ORG = randomUUID();
const OTHER = randomUUID();
const signal = () => new AbortController().signal;

/**
 * An organization's purge (ADR 0037, section 8) against the VictoriaLogs and VictoriaMetrics that
 * Shipkeep pins: its lines and series go, another organization's stay. VictoriaLogs deletes as a
 * task of its own, which needs `-delete.enable`: the step counts as done only once no line is left.
 */
describe('erasing an organization from VictoriaLogs and VictoriaMetrics', () => {
  let stopLogs: () => Promise<void> = () => Promise.resolve();
  let stopMetrics: () => Promise<void> = () => Promise.resolve();
  let logs: VictoriaLogsStore;
  let metrics: VictoriaMetricsStore;
  let eraser: VictoriaEraser;

  beforeAll(async () => {
    const [startedLogs, startedMetrics] = await Promise.all([victoriaLogs(), victoriaMetrics()]);
    stopLogs = startedLogs.stop;
    stopMetrics = startedMetrics.stop;
    logs = new VictoriaLogsStore(startedLogs.url);
    metrics = new VictoriaMetricsStore(startedMetrics.url);
    eraser = new VictoriaEraser(startedMetrics.url, startedLogs.url);
  });
  afterAll(async () => {
    await Promise.all([stopLogs(), stopMetrics()]);
  });

  const line = (org: string, n: number): LogRecord => ({
    line_key: `${String(Date.now())}-${String(n)}`,
    _time: logTime(new Date(Date.now() - 60_000), n),
    _msg: `line ${String(n)}`,
    org,
    project: '019d0000-0000-7000-8000-0000000000b1',
    env: '019d0000-0000-7000-8000-0000000000c1',
    app: '019d0000-0000-7000-8000-0000000000a1',
    instance: '0',
    node: '019d0000-0000-7000-8000-0000000000e1',
    stream: 'stdout',
  });
  const count = async (org: string) => (await logs.query(`{org="${org}"}`, 100)).length;

  it('deletes the organization’s lines, follows the task to its end, and keeps the others', async () => {
    await logs.write([line(ORG, 1), line(ORG, 2), line(OTHER, 3)]);
    const deadline = Date.now() + 30_000;
    while ((await count(ORG)) < 2 && Date.now() < deadline)
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    expect(await count(ORG)).toBe(2);
    let outcome = await eraser.deleteLogs(ORG, signal());
    expect(outcome).toBe('running');
    while (outcome !== 'deleted' && Date.now() < deadline + 30_000) {
      await new Promise((resolve) => {
        setTimeout(resolve, 500);
      });
      outcome = await eraser.deleteLogs(ORG, signal());
    }
    expect(outcome).toBe('deleted');
    expect(await count(ORG)).toBe(0);
    expect(await count(OTHER)).toBe(1);
  });

  it('deletes the organization’s series and keeps the others', async () => {
    const at = Date.now();
    await metrics.write(
      [
        `shipkeep_container_cpu_seconds_total{organization_id="${ORG}",node_id="n"} 1 ${String(at)}`,
        `shipkeep_container_cpu_seconds_total{organization_id="${OTHER}",node_id="n"} 2 ${String(at)}`,
        '',
      ].join('\n'),
    );
    const series = async (org: string) =>
      (
        await metrics.queryInstant(
          `shipkeep_container_cpu_seconds_total{organization_id="${org}"}`,
          new Date(),
        )
      ).length;
    const deadline = Date.now() + 30_000;
    while ((await series(ORG)) === 0 && Date.now() < deadline)
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    expect(await series(ORG)).toBe(1);
    await expect(eraser.deleteMetrics(ORG, signal())).resolves.toBe('deleted');
    expect(await series(ORG)).toBe(0);
    expect(await series(OTHER)).toBe(1);
  });
});
