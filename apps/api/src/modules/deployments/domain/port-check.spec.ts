import type { HealthPlan } from './container-plan';
import { spreadOut, waitsForPort } from './port-check';

describe('the check of a port, by the version of the agent (ADR 0039)', () => {
  it('knows the releases whose agent gives up after three refusals', () => {
    for (const version of ['0.1.0-alpha.1', '0.1.0-beta.2', '0.1.0-beta.7'])
      expect(waitsForPort(version), version).toBe(false);
    // A development build is newer than any of them.
    for (const version of ['0.1.0-beta.8', '0.1.0-rc.1', '0.1.0', '0.2.0', 'dev', undefined])
      expect(waitsForPort(version), String(version)).toBe(true);
  });

  it('leaves the application its two minutes on those, for a port only', () => {
    const port: HealthPlan = {
      path: null,
      port: 3000,
      intervalMs: 1_000,
      timeoutMs: 1_000,
      startPeriodMs: 0,
      healthyThreshold: 1,
    };
    const spread = spreadOut(port);
    expect(spread).toEqual({ ...port, intervalMs: 12_000, unhealthyThreshold: 10 });
    // Its last probe comes before the deadline of two minutes, and gives the reason.
    expect(spread.intervalMs * (10 - 1) + spread.timeoutMs).toBeLessThan(120_000);
    expect(spreadOut({ ...port, intervalMs: 30_000 }).intervalMs).toBe(30_000);
    const path = { ...port, path: '/health' };
    expect(spreadOut(path)).toEqual(path);
    // Who declares how many failures are too many has said how long to wait.
    const declared = { ...port, unhealthyThreshold: 2 };
    expect(spreadOut(declared)).toEqual(declared);
  });
});
