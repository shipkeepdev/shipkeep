import {
  applicationStatus,
  deploymentStatus,
  diskUse,
  duration,
  leftLive,
  servingStatus,
} from './format';

describe('the disk of a server', () => {
  it('reads a free space of 0 as full, and an absent one as unknown', () => {
    expect(diskUse({ disk_bytes: 100, disk_free_bytes: 20 })).toEqual({
      total: 100,
      free: 20,
      percent: 80,
    });
    expect(diskUse({ disk_bytes: 100, disk_free_bytes: 0 })?.percent).toBe(100);
    for (const facts of [
      {},
      { disk_bytes: 100 },
      { disk_bytes: 0, disk_free_bytes: 0 },
      { disk_bytes: 100, disk_free_bytes: 101 },
      { disk_bytes: 100, disk_free_bytes: '20' },
    ])
      expect(diskUse(facts)).toBeNull();
  });
});

describe('deployment status', () => {
  it('names a stop for what it does to the application', () => {
    expect(deploymentStatus('succeeded').label).toBe('live');
    expect(deploymentStatus('succeeded', true).label).toBe('stopped');
    for (const state of ['queued', 'draining'] as const)
      expect(deploymentStatus(state, true).label).toBe('stopping');
    // A stop that did not finish stopped nothing for sure: it reads like any other failure.
    expect(deploymentStatus('failed', true).label).toBe('failed');
    expect(deploymentStatus('cancelled', true).label).toBe('cancelled');
  });

  it('does not read as a stop of the application while it stops the previous release (ADR 0038)', () => {
    expect(deploymentStatus('stopping').label).toBe('stopping the previous release');
    expect(deploymentStatus('releasing').label).toBe('releasing');
  });

  it('names a maintenance change for what it does to the application (ADR 0025)', () => {
    expect(deploymentStatus('succeeded', false, 'enter')).toMatchObject({
      label: 'in maintenance',
    });
    for (const state of ['queued', 'switching'] as const) {
      expect(deploymentStatus(state, false, 'enter').label).toBe('entering maintenance');
      expect(deploymentStatus(state, false, 'leave').label).toBe('leaving maintenance');
    }
    // Once left, the application is live again; a change that did not finish reads as a failure.
    expect(deploymentStatus('succeeded', false, 'leave').label).toBe('live');
    expect(deploymentStatus('failed', false, 'enter').label).toBe('failed');
  });

  it('counts an application as live only when its last deployment started it', () => {
    expect(leftLive({ state: 'succeeded', stop: false })).toBe(true);
    expect(leftLive({ state: 'succeeded', stop: true })).toBe(false);
    // Visitors see the maintenance page: it is not live.
    expect(leftLive({ state: 'succeeded', stop: false, maintenance: 'enter' })).toBe(false);
    expect(leftLive({ state: 'succeeded', stop: false, maintenance: 'leave' })).toBe(true);
    expect(leftLive({ state: 'failed', stop: false })).toBe(false);
    expect(leftLive(undefined)).toBe(false);
  });
});

describe('what an application does now', () => {
  const live = { state: 'succeeded' as const, stop: false, maintenance: null };

  it('is live while a deployment cancelled after its release changed nothing', () => {
    // The case met on a real server: the list said "cancelled" for an application that served.
    expect(applicationStatus([{ ...live, state: 'cancelled' }, live])).toMatchObject({
      label: 'live',
      last: 'cancelled',
    });
    expect(applicationStatus([{ ...live, state: 'failed' }, live])).toMatchObject({
      label: 'live',
      last: 'failed',
    });
    expect(applicationStatus([{ ...live, state: 'rolled_back' }, live])).toMatchObject({
      label: 'live',
      last: 'rolled back',
    });
  });

  it('says what a deployment under way does, and what the serving release left', () => {
    expect(applicationStatus([{ ...live, state: 'starting' }, live])).toMatchObject({
      label: 'starting',
      last: null,
    });
    expect(applicationStatus([live])).toMatchObject({ label: 'live', last: null });
    expect(applicationStatus([{ ...live, stop: true }, live])).toMatchObject({
      label: 'stopped',
      last: null,
    });
    expect(
      applicationStatus([
        { ...live, state: 'failed' },
        { ...live, maintenance: 'enter' },
      ]),
    ).toMatchObject({ label: 'in maintenance', last: 'failed' });
  });

  it('never says live after a failed recreate, which stopped the release before it', () => {
    expect(applicationStatus([{ ...live, state: 'failed', recreate: true }, live])).toMatchObject({
      label: 'failed',
      last: null,
    });
    // A failed rolling deployment left the release before it serving.
    expect(applicationStatus([{ ...live, state: 'failed', recreate: false }, live])).toMatchObject({
      label: 'live',
      last: 'failed',
    });
  });

  it('says how the only deployments ended when none succeeded, and nothing without any', () => {
    expect(applicationStatus([{ ...live, state: 'failed' }])).toMatchObject({
      label: 'failed',
      last: null,
    });
    expect(applicationStatus([])).toBeNull();
  });
});

describe('servingStatus', () => {
  it('follows the replicas once the latest deployment succeeded (#366)', () => {
    expect(servingStatus(0, 1).label).toBe('not running');
    expect(servingStatus(0, 0).label).toBe('not running');
    expect(servingStatus(1, 3).label).toBe('degraded');
    expect(servingStatus(3, 3).label).toBe('live');
  });
});

describe('how long something took', () => {
  it('is written with two units at most, from minutes on', () => {
    const start = '2026-12-19T02:00:00Z';
    const after = (seconds: number) =>
      duration(start, new Date(Date.parse(start) + seconds * 1000).toISOString());
    expect([0, 48, 60, 96, 124, 3599].map(after)).toEqual([
      '0 s',
      '48 s',
      '1 min',
      '1 min 36 s',
      '2 min 4 s',
      '59 min 59 s',
    ]);
    expect([3600, 3900, 7200, 90_061].map(after)).toEqual([
      '1 h',
      '1 h 5 min',
      '2 h',
      '25 h 1 min',
    ]);
    // Still under way: until now. A clock that went back never gives a negative length.
    expect(duration(start, null, Date.parse(start) + 5000)).toBe('5 s');
    expect(after(-30)).toBe('0 s');
  });
});
