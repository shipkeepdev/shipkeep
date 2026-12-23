import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { advance, type DeploymentState, restored, stop } from '@shipkeep/domain';

import { containerName, healthPlan } from './container-plan';
import {
  type Allocation,
  type PipelineContext,
  type PipelineStep,
  plan,
  type StepOutcome,
  type StepState,
} from './pipeline';
import type { DeploymentRecord } from './release';
import type { ReleaseVolume } from './volumes';

/**
 * `deploy.strategy: recreate` (ADR 0038), against agents that keep their containers and routes:
 * the two releases never run together, whatever fails, stops or restarts, and whenever.
 */
const APP = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0123456789ab',
  name: 'billing-api',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0123456789ac',
};
const NODES = [
  '0190f5a8-7b1c-7e2d-8f3a-00000000000a',
  '0190f5a8-7b1c-7e2d-8f3a-00000000000b',
] as const;
const OLD_NODE = '0190f5a8-7b1c-7e2d-8f3a-00000000000c';
const NOW = new Date('2026-12-19T12:00:00Z');
const PAGE = 'maintenance page';
const OLD_HOST = 'old.acme.example.com';
const NEW_HOST = 'new.acme.example.com';

const full: ShipkeepConfig = {
  version: 1,
  name: 'billing-api',
  build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
  run: { port: 3000, healthcheck: { path: '/health' } },
  release: { command: ['node', 'migrate.js'] },
  scale: { replicas: 2 },
  domains: [NEW_HOST],
  deploy: { strategy: 'recreate', drain_timeout: '20s' },
};
const minimal: ShipkeepConfig = {
  version: 1,
  name: 'billing-api',
  build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
  run: { port: 3000 },
  deploy: { strategy: 'recreate' },
};
/** One replica that keeps files in two volumes: `recreate` without the configuration asking. */
const withVolumes: ShipkeepConfig = {
  ...full,
  scale: { replicas: 1 },
  deploy: { drain_timeout: '20s' },
  volumes: [
    { name: 'uploads', path: '/app/uploads' },
    { name: 'cache', path: '/app/cache' },
  ],
};
const replica = (
  release: number,
  index: number,
  nodeId: string,
  hosts: readonly string[] = [],
): Allocation => ({
  index,
  nodeId,
  container: containerName(APP, release, index),
  port: 3000,
  route: { hosts, tls: 'auto' },
});
const at = (hosts: readonly string[], replicas: readonly Allocation[]): Allocation[] =>
  replicas.map((there) => ({ ...there, route: { ...there.route, hosts } }));
/** The release that serves: a replica on a server the new one uses too, and one elsewhere. */
const PREVIOUS = [replica(1, 0, NODES[0]), replica(1, 1, OLD_NODE)];
const TASK = containerName(APP, 2, 'release');

interface Asked {
  readonly step: PipelineStep;
  state: StepState;
}

/** The servers, the deployment and what it asked for. */
class World {
  deployment: DeploymentRecord;
  allocations: Allocation[] = [];
  pinned: string | null = null;
  readonly asked = new Map<string, Asked>();
  readonly outcomes = new Map<string, StepOutcome>();
  /** What runs, or is kept stopped, on the servers. */
  readonly containers = new Map<string, 'created' | 'running' | 'stopped'>();
  readonly routes = new Map<string, { hosts: readonly string[]; to: readonly string[] }>();
  readonly states: DeploymentState[] = ['queued'];
  readonly log: string[] = [];
  /** The release's volumes: recorded once claimed, then made on the servers. */
  volumes: ReleaseVolume[];
  readonly made = new Set<string>();
  /** A backup reads the volumes, and keeps what uses them paused. */
  paused = false;
  problem: string | null = null;

  constructor(
    readonly config: ShipkeepConfig,
    readonly previous: readonly Allocation[] = PREVIOUS,
    readonly previousHosts: readonly string[] = config.domains ? [OLD_HOST] : [],
    readonly serving: readonly Allocation[] = previous,
  ) {
    this.volumes = (config.volumes ?? []).map((volume) => ({
      ...volume,
      dockerName: null,
      made: false,
    }));
    this.deployment = {
      id: '0190f5a8-7b1c-7e2d-8f3a-00000000000d',
      organizationId: '0190f5a8-7b1c-7e2d-8f3a-00000000000e',
      applicationId: APP.id,
      releaseId: '0190f5a8-7b1c-7e2d-8f3a-0000000000f2',
      state: 'queued',
      plan: { build: false, release: config.release !== undefined, recreate: true },
      trigger: 'manual',
      actorId: null,
      startedAt: NOW,
      finishedAt: null,
      error: null,
    };
    for (const { container } of previous)
      this.containers.set(
        container,
        serving.some((s) => s.container === container) ? 'running' : 'stopped',
      );
    if (previousHosts.length)
      for (const { nodeId, container } of serving)
        this.routes.set(nodeId, { hosts: previousHosts, to: [container] });
  }

  context(): PipelineContext {
    return {
      deployment: this.deployment,
      application: APP,
      release: {
        id: this.deployment.releaseId,
        number: 2,
        image: 'ghcr.io/acme/billing:1.4.2',
        pinnedImage: this.pinned,
        config: this.config,
        commitSha: null,
      },
      allocations: this.allocations,
      previous: at(this.previousHosts, this.previous),
      serving: at(this.previousHosts, this.serving),
      servingHealth: healthPlan(this.config),
      volumes: this.volumes,
      paused: this.paused,
      steps: new Map([...this.outcomes]),
    };
  }

  /** One decision of the control plane; false when it has nothing more to do. */
  decide(): boolean {
    const decision = plan(this.context());
    switch (decision.kind) {
      case 'done':
        return false;
      case 'resolve_image':
        this.pinned = `ghcr.io/acme/billing@sha256:${'c'.repeat(64)}`;
        return true;
      case 'place':
        this.allocations = Array.from({ length: decision.replicas }, (_, index) =>
          replica(2, index, NODES[index % 2] ?? NODES[0], this.config.domains),
        );
        return true;
      case 'claim_volumes':
        expect(decision.nodeId).toBe(NODES[0]);
        this.volumes = this.volumes.map((v) => ({ ...v, dockerName: `sk-vol-${v.name}` }));
        return true;
      case 'volumes_made':
        // Recorded on the word of the servers alone.
        if (this.volumes.some((v) => !this.made.has(v.dockerName ?? '')))
          throw new Error('recorded a volume no server made');
        this.volumes = this.volumes.map((v) => ({ ...v, made: true }));
        return true;
      case 'volumes_restored':
        this.volumes = this.volumes.map(({ restoreId: _, ...volume }) => volume);
        return true;
      case 'run':
        for (const step of decision.steps) {
          // Thrown, not expected: the properties below take thousands of steps.
          if (this.asked.has(step.key)) throw new Error(`${step.key} is asked twice`);
          this.set({ step, state: 'queued' });
        }
        return true;
      case 'advance':
        this.deployment = { ...this.deployment, ...advance(this.deployment, NOW) };
        this.states.push(this.deployment.state);
        return true;
      case 'fail':
        this.end('failed', decision.reason);
        return true;
      case 'restored':
        this.problem = decision.problem;
        this.deployment = { ...this.deployment, ...restored(this.deployment, decision.problem) };
        return true;
      default:
        throw new Error(`unexpected decision ${decision.kind}`);
    }
  }

  end(outcome: 'failed' | 'cancelled', reason: string) {
    const ended = stop(this.deployment, outcome, reason, NOW);
    this.deployment = { ...this.deployment, ...ended.deployment };
    this.states.push(this.deployment.state);
  }

  set(asked: Asked, outcome: Omit<StepOutcome, 'state'> = {}) {
    this.asked.set(asked.step.key, asked);
    this.outcomes.set(asked.step.key, { state: asked.state, ...outcome });
  }

  unsettled(): Asked[] {
    return [...this.asked.values()].filter(
      ({ state }) => state === 'queued' || state === 'running',
    );
  }

  /** The agent starts on an action: a release task then runs. */
  begin(asked: Asked) {
    if (asked.step.kind === 'run_release_task' || asked.step.kind === 'create_container')
      this.expectItsData(asked.step.container.volumes);
    if (asked.step.kind === 'run_release_task') this.change(TASK, 'running');
    this.set({ ...asked, state: 'running' });
  }

  /** The agent ends an action, with what it does on the server unless it is `refused`. */
  finish(asked: Asked, refused?: StepState, acts = false) {
    const { step } = asked;
    // Nobody removed the task of an agent that never came back in time, or could not undo it.
    if (step.kind === 'run_release_task' && refused !== 'expired' && refused !== 'failed')
      this.containers.delete(TASK);
    if (refused && !acts) {
      this.set({ step, state: refused }, { reason: 'action_failed' });
      return;
    }
    const state = refused ?? (this.act(step) ? 'succeeded' : 'compensated');
    if (refused) this.act(step);
    this.set(
      { step, state },
      state !== 'succeeded'
        ? { reason: 'action_failed' }
        : step.kind === 'create_container'
          ? { containerId: step.container.name }
          : step.kind === 'health_check'
            ? { healthy: true }
            : step.kind === 'run_release_task'
              ? { exitCode: 0 }
              : {},
    );
  }

  /** An agent that restarts resumes what it can; a release task it was running is undone. */
  restart(nodeId: string) {
    for (const asked of this.unsettled())
      if (asked.step.nodeId === nodeId && asked.state === 'running')
        if (asked.step.kind === 'run_release_task') this.finish(asked, 'compensated');
        else this.set({ ...asked, state: 'queued' });
  }

  private act(step: PipelineStep): boolean {
    this.log.push(step.key.split(':').slice(2).join(':'));
    switch (step.kind) {
      case 'ensure_volume':
        this.made.add(step.volume);
        return true;
      case 'create_container':
        this.change(step.container.name, 'created');
        return true;
      case 'start_container':
        if (!this.containers.has(step.containerId)) return false;
        this.change(step.containerId, 'running');
        return true;
      case 'stop_container':
        if (this.containers.has(step.container)) this.change(step.container, 'stopped');
        return true;
      case 'remove_container':
        this.containers.delete(step.container);
        return true;
      case 'remove_route':
        this.routes.delete(step.nodeId);
        return true;
      case 'upsert_route':
        // The agent refuses a route to a container that does not run (ADR 0017).
        if (step.upstreams.some((u) => this.containers.get(u.container) !== 'running'))
          return false;
        this.routes.set(step.nodeId, {
          hosts: step.hosts,
          to: step.maintenance ? [PAGE] : step.upstreams.map((u) => u.container),
        });
        return true;
      default:
        return true;
    }
  }

  /** Every change of a container keeps the promise: never two releases at once. */
  private change(container: string, state: 'created' | 'running' | 'stopped') {
    this.containers.set(container, state);
    const running = [...this.containers]
      .filter(([, now]) => now === 'running')
      .map(([name]) => name);
    const old = running.filter((name) => this.previous.some((p) => p.container === name));
    if (old.length && old.length < running.length)
      throw new Error(`two releases run together: ${running.join(', ')}; ${this.log.join(' ')}`);
    // No previous replica stops while a route still sends it visitors.
    for (const { to } of this.routes.values())
      if (state === 'stopped' && to.includes(container))
        throw new Error(`${container} stopped while a route serves it`);
  }

  /** No container of the release is ever made without every volume, already there. */
  private expectItsData(mounted: readonly { name: string; path: string }[]) {
    const wanted = (this.config.volumes ?? []).map((v) => `sk-vol-${v.name} ${v.path}`);
    const found = mounted.map(({ name, path }) => `${name} ${path}`);
    if (found.join() !== wanted.join() || mounted.some(({ name }) => !this.made.has(name)))
      throw new Error(`a container without its data: ${found.join() || 'nothing mounted'}`);
  }

  /** The servers as they were before the deployment, and the application free again. */
  expectPrevious(label: string) {
    const before = new World(this.config, this.previous, this.previousHosts, this.serving);
    expect(Object.fromEntries(this.containers), label).toEqual(
      Object.fromEntries(before.containers),
    );
    expect(Object.fromEntries(this.routes), label).toEqual(Object.fromEntries(before.routes));
    expect(this.deployment.restoring ?? false, label).toBe(false);
    expect(this.problem, label).toBeNull();
  }
}

/** Runs to the end: the agents do each step in turn, unless `refuse` says how it ends instead. */
function simulate(
  world: World,
  refuse?: (step: PipelineStep) => { state: StepState; acts?: boolean } | undefined,
): World {
  for (let round = 0; round < 300; round++) {
    if (!world.decide()) return world;
    for (const asked of world.unsettled()) {
      const refused = refuse?.(asked.step);
      world.begin(asked);
      world.finish(asked, refused?.state, refused?.acts);
    }
  }
  throw new Error('the deployment did not end');
}

describe('a recreate deployment (ADR 0038)', () => {
  it('pulls, shows the page, stops, releases, starts, then switches and removes the previous one', () => {
    const world = simulate(new World(full));
    expect(world.states).toEqual([
      'queued',
      'stopping',
      'releasing',
      'scheduling',
      'starting',
      'health_checking',
      'switching',
      'draining',
      'succeeded',
    ]);
    const [first, second] = PREVIOUS.map((p) => p.container);
    expect(
      [...world.asked.values()].map(({ step }) => step.key.split(':').slice(2).join(':')),
    ).toEqual([
      `net:${NODES[0]}`,
      `net:${NODES[1]}`,
      `pull:${NODES[0]}`,
      `pull:${NODES[1]}`,
      `page:${NODES[0]}`,
      `page:${OLD_NODE}`,
      `stop:${first}`,
      `stop:${second}`,
      'task',
      'create:0',
      'create:1',
      'start:0',
      'start:1',
      'health:0',
      'health:1',
      `route:${NODES[0]}`,
      `route:${NODES[1]}`,
      `unroute:${OLD_NODE}`,
      `remove:${first}`,
      `remove:${second}`,
    ]);
    // The page waits for the requests under way; once it shows, nothing is left to drain.
    const routes = [...world.asked.values()].flatMap(({ step }) =>
      step.kind === 'upsert_route' || step.kind === 'remove_route' ? [step] : [],
    );
    expect(routes[0]).toMatchObject({
      maintenance: true,
      upstreams: [],
      hosts: [OLD_HOST],
      drainMs: 20_000,
    });
    expect(routes.at(-1)).toMatchObject({ kind: 'remove_route', drainMs: 0 });
    expect(Object.fromEntries(world.routes)).toEqual({
      [NODES[0]]: { hosts: [NEW_HOST], to: [containerName(APP, 2, 0)] },
      [NODES[1]]: { hosts: [NEW_HOST], to: [containerName(APP, 2, 1)] },
    });
    expect([...world.containers.keys()]).toEqual([
      containerName(APP, 2, 0),
      containerName(APP, 2, 1),
    ]);
    for (const key of world.asked.keys()) expect(key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });

  it('deploys the first release, and one without a domain, with nothing to show a page on', () => {
    const first = simulate(new World(full, [], []));
    expect(first.deployment.state).toBe('succeeded');
    expect(first.log.some((step) => /^(page|stop|remove)/.test(step))).toBe(false);
    const internal = simulate(new World(minimal));
    expect(internal.deployment.state).toBe('succeeded');
    expect(internal.routes.size).toBe(0);
    expect(internal.log.filter((step) => step.startsWith('stop'))).toHaveLength(2);
  });

  it('makes the volumes before anything stops, then mounts them in the task and the replica', () => {
    const world = simulate(new World(withVolumes));
    expect(world.deployment.state).toBe('succeeded');
    const steps = world.log.map((step) => step.split(':').slice(0, 2).join(':'));
    expect(steps.slice(0, 8)).toEqual([
      `net:${NODES[0]}`,
      `pull:${NODES[0]}`,
      'volume:uploads',
      'volume:cache',
      `page:${NODES[0]}`,
      `page:${OLD_NODE}`,
      `stop:${PREVIOUS[0]?.container ?? ''}`,
      `stop:${PREVIOUS[1]?.container ?? ''}`,
    ]);
  });

  it('waits for a backup that keeps the application paused before anything stops', () => {
    const world = new World(withVolumes);
    world.paused = true;
    for (let round = 0; round < 40; round++) {
      world.decide();
      for (const asked of world.unsettled()) world.finish(asked);
    }
    // The volumes are there, and the previous release still has its route.
    expect(world.deployment.state).toBe('stopping');
    expect(world.log.at(-1)).toMatch(/^volume:/);
    world.paused = false;
    expect(simulate(world).deployment.state).toBe('succeeded');
  });

  it('fills a volume from its backup before anything stops, and changes nothing when it cannot', () => {
    const restoring = (world: World): World => {
      world.volumes = world.volumes.map((volume, index) =>
        index ? volume : { ...volume, restoreId: 'r1' },
      );
      return world;
    };
    const world = simulate(restoring(new World(withVolumes)));
    expect(world.deployment.state).toBe('succeeded');
    const steps = world.log.map((step) => step.split(':').slice(0, 2).join(':'));
    // Made, then filled, then the page: the previous release serves until the data is there.
    expect(steps.slice(2, 6)).toEqual([
      'volume:uploads',
      'volume:cache',
      'data:uploads',
      `page:${NODES[0]}`,
    ]);
    expect(
      [...world.asked.values()].flatMap(({ step }) =>
        step.kind === 'restore_volume' ? [step] : [],
      ),
    ).toMatchObject([{ volume: 'sk-vol-uploads', restoreId: 'r1', nodeId: NODES[0] }]);
    const failed = simulate(restoring(new World(withVolumes)), (step) =>
      step.kind === 'restore_volume' ? { state: 'compensated' } : undefined,
    );
    expect(failed.deployment.state).toBe('failed');
    expect(failed.log.some((step) => /^(page|stop|task|create|start)/.test(step))).toBe(false);
    failed.expectPrevious('the backup did not come back');
  });

  it('asks for a volume its server made before as one that must exist, and starts nothing without it', () => {
    const ensured = (world: World) =>
      [...world.asked.values()].flatMap(({ step }) =>
        step.kind === 'ensure_volume' ? [[step.volume, step.mustExist]] : [],
      );
    // Never made: the server may create them. One it made before: it may not.
    expect(ensured(simulate(new World(withVolumes)))).toEqual([
      ['sk-vol-uploads', false],
      ['sk-vol-cache', false],
    ]);
    const world = new World(withVolumes);
    world.volumes = world.volumes.map((volume) => ({
      ...volume,
      dockerName: `sk-vol-${volume.name}`,
      made: volume.name === 'uploads',
    }));
    while (world.deployment.state !== 'failed' && world.decide())
      for (const asked of world.unsettled())
        if (asked.step.kind === 'ensure_volume')
          world.set({ ...asked, state: 'compensated' }, { reason: 'volume_missing' });
        else world.finish(asked);
    expect(ensured(world)).toEqual([['sk-vol-uploads', true]]);
    expect(world.deployment.error).toBe(
      'The server no longer has a volume of this application that it made before: its disk was replaced, or the volume was removed there. Nothing was stopped and nothing was started, since the application would start without its data. Restore the disk of that server, or give the volume another name in the configuration to start with it empty.',
    );
    expect(world.log.some((step) => /^(page|stop|task|create|start)/.test(step))).toBe(false);
    simulate(world).expectPrevious('a volume is gone');
  });

  it('never makes a container without its data, nor two replicas with volumes', () => {
    const world = new World(withVolumes);
    while (world.deployment.state !== 'releasing') {
      world.decide();
      for (const asked of world.unsettled()) world.finish(asked);
    }
    world.volumes = world.volumes.map((volume, index) =>
      index ? volume : { ...volume, dockerName: null },
    );
    expect(() => plan(world.context())).toThrow(
      expect.objectContaining({ code: 'volumes_not_there' }),
    );
    // A release made before the validators refused it.
    const twice = simulate(new World({ ...withVolumes, scale: { replicas: 2 } }));
    expect(twice.deployment.error).toBe(
      'An application with volumes runs one replica: set scale.replicas to 1.',
    );
    twice.expectPrevious('two replicas');
  });

  it('puts the previous release back when any step before the end of the switch fails', () => {
    for (const config of [full, minimal, withVolumes])
      for (const target of simulate(new World(config)).asked.keys())
        for (const [state, acts] of [
          ['compensated', false],
          ['failed', false],
          // What it did stays: the agent could not undo it, or no one heard of its end.
          ['failed', true],
          ['expired', true],
        ] as const) {
          const world = simulate(new World(config), (step) =>
            step.key === target ? { state, acts } : undefined,
          );
          const label = `${target} ${state}${acts ? ', done' : ''}`;
          expect(world.deployment.state, label).toBe('failed');
          const draining = /:(unroute|remove):/.test(target);
          if (draining) {
            // The new release already serves.
            expect(world.deployment.restoring, label).toBeUndefined();
            expect(world.containers.get(containerName(APP, 2, 0)), label).toBe('running');
            expect(world.states, label).toContain('draining');
            continue;
          }
          // A container that was made although its step did not succeed never started.
          if (target.includes(':create:') && acts)
            for (const { container } of world.allocations) {
              expect(world.containers.get(container), label).not.toBe('running');
              world.containers.delete(container);
            }
          world.expectPrevious(label);
        }
  });

  it('puts it back on a non-zero release exit, an unhealthy replica and a lost container id', () => {
    for (const [kind, outcome, error] of [
      ['run_release_task', { exitCode: 3 }, 'The release command exited with code 3.'],
      ['health_check', { healthy: false }, 'A replica did not become healthy.'],
      ['create_container', {}, 'The agent returned no container id.'],
    ] as const) {
      const world = new World(full);
      for (let round = 0; round < 100 && world.decide(); round++)
        for (const asked of world.unsettled()) {
          world.begin(asked);
          world.finish(asked);
          if (asked.step.kind === kind)
            world.set({ step: asked.step, state: 'succeeded' }, outcome);
        }
      expect(world.deployment.error).toBe(error);
      world.expectPrevious(kind);
    }
  });

  it('touches nothing when it is cancelled or fails while the image is pulled', () => {
    const world = new World(full);
    while (!world.asked.has(`d:${world.deployment.id}:pull:${NODES[0]}`)) {
      world.decide();
      for (const asked of world.unsettled())
        if (asked.step.kind === 'ensure_network') world.finish(asked);
    }
    world.end('cancelled', 'Cancelled by a user.');
    // A pull can last: it holds nothing back, since the previous release never stopped.
    expect(world.unsettled().map(({ step }) => step.kind)).toEqual(['pull_image', 'pull_image']);
    world.decide();
    expect(world.decide()).toBe(false);
    world.expectPrevious('pull');
    expect(world.asked.size).toBe(4);
  });

  it('waits for what is under way before it starts the previous release again', () => {
    const world = new World({ ...minimal, release: { command: ['migrate'] } });
    const task = `d:${world.deployment.id}:task`;
    while (!world.asked.has(task)) {
      world.decide();
      for (const asked of world.unsettled()) if (asked.step.key !== task) world.finish(asked);
    }
    const running = world.asked.get(task);
    if (!running) throw new Error('no task');
    world.begin(running);
    world.end('cancelled', 'Cancelled by a user.');
    for (const state of ['running', 'compensating'] as const) {
      world.set({ step: running.step, state });
      expect(plan(world.context())).toEqual({ kind: 'run', steps: [] });
    }
    world.finish({ step: running.step, state: 'running' });
    simulate(world);
    world.expectPrevious('task');
  });

  it('checks the previous release behind the page before it gives its routes back', () => {
    const steps = (config: ShipkeepConfig, recheck?: StepState) => {
      const world = simulate(new World(config), (step) =>
        step.kind === 'start_container' && step.key.includes(':start:')
          ? { state: 'failed' }
          : recheck && step.key.includes(':recheck:')
            ? { state: recheck }
            : undefined,
      );
      world.expectPrevious(`recheck ${recheck ?? 'healthy'}`);
      return [...world.asked.keys()]
        .map((key) => key.split(':')[2] ?? '')
        .filter((name) => ['restart', 'recheck', 'restore'].includes(name));
    };
    const all = ['restart', 'restart', 'recheck', 'recheck', 'restore', 'restore'];
    expect(steps(full)).toEqual(all);
    // It serves as it did before, also when its check fails or nobody heard of its end.
    for (const state of ['failed', 'compensated', 'expired'] as const)
      expect(steps(full, state), state).toEqual(all);
    // Nothing to wait for without a health check, and no visitor to keep waiting without a route.
    expect(steps({ ...full, run: { port: 3000 } })).toEqual(
      all.filter((name) => name !== 'recheck'),
    );
    const { domains: _none, ...internal } = full;
    expect(steps(internal)).toEqual(['restart', 'restart']);
  });

  it('gives its routes back at once to a release that was never stopped', () => {
    const world = new World(full);
    const named = (name: string) =>
      [...world.asked.values()].filter(({ step }) => step.key.split(':')[2] === name);
    while (named('page').length < 2) {
      for (const asked of world.unsettled()) world.finish(asked);
      world.decide();
    }
    for (const asked of world.unsettled()) world.finish(asked);
    world.end('cancelled', 'Cancelled by a user.');
    simulate(world);
    world.expectPrevious('cancelled behind the page');
    expect(named('stop')).toHaveLength(0);
    expect(named('recheck')).toHaveLength(0);
    expect(named('restore')).toHaveLength(2);
  });

  it('removes a release task whose end no one knows, before the previous release starts', () => {
    const world = simulate(new World(full), (step) =>
      step.kind === 'run_release_task' ? { state: 'expired' } : undefined,
    );
    const removed = world.log.indexOf(`remove:${TASK}`);
    expect(removed).toBeGreaterThan(-1);
    expect(removed).toBeLessThan(world.log.findIndex((step) => step.startsWith('restart:')));
    world.expectPrevious('task');
  });

  it('starts again only the release that served, not an older one left stopped', () => {
    // The draining of release 1 failed when release 3 replaced it: it stayed, stopped.
    const older = replica(1, 0, NODES[1]);
    const serving = [replica(3, 0, NODES[0])];
    const world = simulate(new World(full, [older, ...serving], [OLD_HOST], serving), (step) =>
      step.kind === 'health_check' ? { state: 'failed' } : undefined,
    );
    expect(world.containers.get(older.container)).toBe('stopped');
    world.expectPrevious('older release');
  });

  it('asks again for a step of the restoration, each time under a new key', () => {
    let offline = 12;
    let refusals = 4;
    const world = simulate(new World(full), (step) => {
      if (step.kind === 'health_check') return { state: 'failed' };
      // Out of reach again and again: no limit. Refused: up to five times.
      if (step.key.includes(':cleanup:0') && offline-- > 0) return { state: 'expired' };
      if (step.key.includes(':restart:') && refusals-- > 0) return { state: 'compensated' };
      return undefined;
    });
    world.expectPrevious('asked again');
    expect(world.asked.has(`d:${world.deployment.id}:cleanup:0:r13`)).toBe(true);
    for (const key of world.asked.keys()) expect(key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });

  it('gives up on a step refused five times, says so, and frees the application', () => {
    const problem =
      'The previous release could not be put back: check its server, then deploy again.';
    const broken = (refused: string) =>
      simulate(new World(full), (step) =>
        step.kind === 'health_check' || step.key.includes(refused)
          ? { state: 'compensated' }
          : undefined,
      );
    for (const refused of [
      ':cleanup:0',
      `:restart:${PREVIOUS[0]?.container ?? ''}`,
      `:restore:${OLD_NODE}`,
    ]) {
      const world = broken(refused);
      expect(world.deployment, refused).toMatchObject({ state: 'failed', restoring: false });
      expect(world.deployment.error, refused).toBe(
        `Step health compensated: action failed ${problem}`,
      );
      expect(
        [...world.asked.keys()].filter((key) => key.includes(refused)),
        refused,
      ).toHaveLength(5);
    }
    // The new release may still run: the previous one is not started beside it.
    expect([...broken(':cleanup:0').asked.keys()].some((key) => key.includes(':restart:'))).toBe(
      false,
    );
    // One replica does not start: the other one serves again.
    const half = broken(`:restart:${PREVIOUS[0]?.container ?? ''}`);
    expect(Object.fromEntries(half.routes)).toEqual({
      [NODES[0]]: { hosts: [OLD_HOST], to: [PAGE] },
      [OLD_NODE]: { hosts: [OLD_HOST], to: [PREVIOUS[1]?.container] },
    });
  });

  it('says what to do when an agent is too old to serve the page, and stops nothing', () => {
    const world = new World(full);
    for (let round = 0; round < 100 && world.decide(); round++)
      for (const asked of world.unsettled()) {
        world.finish(asked);
        if (asked.step.key.includes(':page:'))
          world.set({ step: asked.step, state: 'failed' }, { reason: 'invalid_input' });
      }
    expect(world.deployment.error).toContain('its agent is too old');
    expect(world.log.some((step) => step.startsWith('stop:'))).toBe(false);
    world.expectPrevious('page');
  });

  it('waits for the private network of the new replicas before it stops the previous ones', () => {
    const world = new World(minimal);
    while (world.deployment.state !== 'stopping' || !world.allocations.length) world.decide();
    const routed = { subnet: '10.216.8.0/27', address: '10.216.8.2', named: false };
    world.allocations = world.allocations.map((a) => ({ ...a, routed }));
    expect(plan(world.context())).toEqual({ kind: 'run', steps: [] });
    world.allocations = world.allocations.map((a) => ({
      ...a,
      routed: { ...routed, waitedOut: true },
    }));
    expect(plan(world.context())).toMatchObject({ kind: 'fail' });
    world.allocations = world.allocations.map((a) => ({
      ...a,
      routed: { ...routed, named: true },
    }));
    const next = plan(world.context());
    expect(next.kind === 'run' && next.steps.map((step) => step.kind)).toEqual(['ensure_network']);
  });
});

/** Small deterministic PRNG (mulberry32): a failing run replays exactly from its seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('recreate properties (ADR 0038)', () => {
  // The servers take their actions in any order, agents restart, steps fail before or after they
  // acted, a user cancels: `World.change` throws as soon as two releases run together.
  it('never runs two releases together, and ends with one of them serving', () => {
    const ends = { succeeded: 0, failed: 0, cancelled: 0 };
    for (let seed = 1; seed <= 1000; seed++) {
      const next = random(seed);
      const pick = <T>(items: readonly T[]): T | undefined =>
        items[Math.floor(next() * items.length)];
      const world = new World(pick([full, minimal, withVolumes]) ?? full);
      const trouble = next() < 0.75;
      const refusals = new Map<string, number>();
      let idle = 0;
      for (let turn = 0; idle < 2; turn++) {
        if (turn > 3000) throw new Error(`seed ${String(seed)} does not end`);
        if (trouble && next() < 0.01 && !world.deployment.finishedAt)
          world.end('cancelled', 'Cancelled by a user.');
        if (trouble && next() < 0.02) world.restart(pick([...NODES, OLD_NODE]) ?? '');
        const asked = pick(world.unsettled());
        if (!asked || next() < 0.4) {
          const more = world.decide();
          idle = more || world.unsettled().length ? 0 : idle + 1;
        } else if (asked.state === 'queued') world.begin(asked);
        else {
          // A step of the restoration is refused at most four times: past five, it gives up.
          const base = asked.step.key.replace(/:r\d+$/, '');
          const undo = /:(cleanup|restart|restore|unroute-new):/.test(base);
          const count = refusals.get(base) ?? 0;
          const refused = trouble && count < 4 && next() < (undo ? 0.3 : 0.03);
          if (refused) refusals.set(base, count + 1);
          world.finish(
            asked,
            refused ? (pick(['compensated', 'failed', 'expired'] as const) ?? 'failed') : undefined,
          );
        }
      }
      const { state } = world.deployment;
      if (state !== 'succeeded' && state !== 'failed' && state !== 'cancelled')
        throw new Error(`seed ${String(seed)} ends ${state}`);
      ends[state]++;
      if (state === 'succeeded' || world.states.includes('draining'))
        for (const { container } of world.allocations)
          expect(world.containers.get(container), `seed ${String(seed)}`).toBe('running');
      else world.expectPrevious(`seed ${String(seed)}`);
    }
    // Each end is well covered.
    expect(Math.min(...Object.values(ends))).toBeGreaterThan(100);
  });
});
