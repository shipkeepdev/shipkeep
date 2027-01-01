import { type Deployment } from '../delivery/delivery-api';
import {
  applicationStatus,
  deploymentStatus,
  diskUse,
  duration,
  leftLive,
  nodeStatus,
  lastLive,
  pastDeployment,
  replicaStatus,
  servingDeployment,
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
  const live = { stop: false, maintenance: null };
  const latest = (state: Deployment['state'], more = {}) => ({ ...live, state, ...more });

  it('is live while a deployment cancelled after its release changed nothing', () => {
    // The case met on a real server: the list said "cancelled" for an application that served.
    expect(applicationStatus([latest('cancelled')], live)).toMatchObject({
      label: 'live',
      last: 'cancelled',
    });
    expect(applicationStatus([latest('failed')], live)).toMatchObject({
      label: 'live',
      last: 'failed',
    });
    expect(applicationStatus([latest('rolled_back')], live)).toMatchObject({
      label: 'live',
      last: 'rolled back',
    });
  });

  it('says what a deployment under way does, and what the serving release left', () => {
    expect(applicationStatus([latest('starting')], live)).toMatchObject({
      label: 'starting',
      last: null,
    });
    expect(applicationStatus([latest('succeeded')], live)).toMatchObject({
      label: 'live',
      last: null,
    });
    expect(applicationStatus([latest('succeeded', { stop: true })], live)).toMatchObject({
      label: 'stopped',
      last: null,
    });
    expect(applicationStatus([latest('failed')], { ...live, maintenance: 'enter' })).toMatchObject({
      label: 'in maintenance',
      last: 'failed',
    });
    expect(applicationStatus([latest('failed')], { ...live, stop: true })).toMatchObject({
      label: 'stopped',
      last: 'failed',
    });
  });

  it('takes a deployment that succeeded after the applications were read', () => {
    expect(applicationStatus([latest('succeeded')], null)).toMatchObject({ label: 'live' });
    const stopped = latest('succeeded', { stop: true });
    expect(applicationStatus([latest('cancelled'), stopped], live)).toMatchObject({
      label: 'stopped',
      last: 'cancelled',
    });
    expect(applicationStatus([latest('succeeded', { stop: true })], live)).toMatchObject({
      label: 'stopped',
      last: null,
    });
  });

  it('never says live after a failed recreate, which stopped the release before it', () => {
    expect(applicationStatus([latest('failed', { recreate: true })], live)).toMatchObject({
      label: 'failed',
      last: null,
    });
    // A failed rolling deployment left the release before it serving.
    expect(applicationStatus([latest('failed', { recreate: false })], live)).toMatchObject({
      label: 'live',
      last: 'failed',
    });
  });

  it('says how the only deployments ended when none succeeded, and nothing without any', () => {
    expect(applicationStatus([latest('failed')], null)).toMatchObject({
      label: 'failed',
      last: null,
    });
    expect(applicationStatus([], null)).toBeNull();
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

describe('the pulse of what runs', () => {
  const over = { stop: false, maintenance: null };
  const application = (state: Deployment['state'], serving: typeof over | null = over, more = {}) =>
    applicationStatus([{ ...over, state, ...more }], serving)?.pulse;

  it('beats only while an application is live, and is flat once nothing of it answers', () => {
    expect(application('succeeded')).toBe('beats');
    // The release before the failed one still serves.
    expect(application('failed')).toBe('beats');
    expect(application('failed', null)).toBe('flat');
    expect(application('failed', over, { recreate: true })).toBe('flat');
    expect(application('succeeded', over, { stop: true })).toBe('flat');
    expect(application('succeeded', over, { maintenance: 'enter' })).toBe('flat');
    expect(application('starting')).toBe('faint');
  });

  it('follows the replicas: one that runs is enough to answer', () => {
    expect([servingStatus(3, 3), servingStatus(1, 3), servingStatus(0, 3)]).toMatchObject([
      { pulse: 'beats' },
      { pulse: 'beats' },
      { pulse: 'flat' },
    ]);
  });

  it('is absent from a deployment that ended: it is over, whatever became of the application', () => {
    for (const state of ['succeeded', 'failed', 'cancelled', 'rolled_back'] as const)
      expect(deploymentStatus(state).pulse).toBeUndefined();
    expect(deploymentStatus('building').pulse).toBe('faint');
  });

  it('of a server is flat as soon as its heartbeats stop coming', () => {
    const pulse = (status: Parameters<typeof nodeStatus>[0]) => nodeStatus(status).pulse;
    expect(pulse('ready')).toBe('beats');
    expect(pulse('suspect')).toBe('flat');
    expect(pulse('down')).toBe('flat');
  });

  it('of a container beats only while it runs', () => {
    const pulse = (state: string, stopReason: string | null = null) =>
      replicaStatus({ state, stopReason })?.pulse;
    expect(pulse('running')).toBe('beats');
    expect(pulse('exited')).toBe('flat');
    expect(pulse('exited', 'disk_limit')).toBe('flat');
    expect(pulse('restarting')).toBe('faint');
  });

  it('belongs to the one deployment that runs now', () => {
    const deployment = (id: string, state: string, stop = false) =>
      ({ id, state, stop, maintenance: null }) as Deployment;
    const [failed, second, first] = [
      deployment('3', 'failed'),
      deployment('2', 'succeeded'),
      deployment('1', 'succeeded'),
    ];
    expect(servingDeployment([failed, second, first])?.id).toBe('2');
    expect(servingDeployment([deployment('4', 'succeeded', true), second])).toBeUndefined();
    expect(servingDeployment([])).toBeUndefined();

    // A failed recreate stopped the release before it, and may not have put it back.
    const recreated = { ...failed, recreate: true };
    expect(servingDeployment([recreated, second])).toBeUndefined();
    expect(servingDeployment([deployment('5', 'building'), recreated, second])).toBeUndefined();
    expect(servingDeployment([deployment('5', 'succeeded'), recreated, second])?.id).toBe('5');
    // Where the replicas are known, they decide.
    expect(lastLive([recreated, second])?.id).toBe('2');

    // The others are no longer live: they succeeded, and are over.
    expect(pastDeployment(second, true)).toMatchObject({ label: 'live', pulse: 'beats' });
    expect(pastDeployment(first, false)).toMatchObject({ label: 'succeeded' });
    expect(pastDeployment(first, false).pulse).toBeUndefined();
    expect(pastDeployment(failed, false)).toMatchObject({ label: 'failed' });
    expect(pastDeployment(deployment('4', 'succeeded', true), false).label).toBe('stopped');
  });
});
