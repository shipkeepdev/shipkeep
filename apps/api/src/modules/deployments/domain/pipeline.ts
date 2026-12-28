import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { isFinished, type RoutingOutcome } from '@shipkeep/domain';

import {
  type ContainerPlan,
  containerName,
  containerPlan,
  durationMs,
  environmentNetwork,
  type HealthPlan,
  healthPlan,
  routedEnvironmentNetwork,
} from './container-plan';
import { type ActionReason, reasonText } from '../../fleet/domain/agent-action';

import { type DeploymentRecord, repositoryPath } from './release';
import { type ReleaseVolume, volumesNotThere } from './volumes';

/** What a server's route answers to for an application, and whether it is encrypted (ADR 0039). */
export interface Route {
  /** Empty: the application has no route there. */
  readonly hosts: readonly string[];
  /** `auto`: HTTPS, with a certificate for each name. `off`: plain HTTP, for a test address. */
  readonly tls: 'auto' | 'off';
}

/** One replica of the release on a node (SPEC 4 `Allocation`), placed before it starts. */
export interface Allocation {
  readonly index: number;
  readonly nodeId: string;
  readonly container: string;
  /** Port its release listens on (`run.port`), so routes can be restored to older releases. */
  readonly port: number;
  /**
   * The route to it, recorded when it was placed: a deployment that fails puts back exactly what
   * was there, whatever the configuration or the server says since (issue #485, ADR 0039).
   */
  readonly route: Route;
  /**
   * On a server that serves routed networks (ADR 0034): its environment's /27 there, the address
   * the control plane gave the replica in it, and whether the server holds a private network set
   * that names that /27, without which its agent refuses to create the network.
   */
  readonly routed?: {
    readonly subnet: string;
    readonly address: string;
    readonly named: boolean;
    /** It has waited longer than a server takes to apply a set: something refuses it. */
    readonly waitedOut?: boolean;
  };
}

/** Agent action states as the control plane records them (M1.4a2). */
export type StepState =
  | 'queued'
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'compensating'
  | 'compensated'
  | 'expired';

/** What the pipeline observed for one of its agent actions. */
/** An archive as its server sent it, encrypted: its size, its SHA-256 and its parts. */
export interface SentArchive {
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly parts: number;
}

export interface StepOutcome {
  readonly state: StepState;
  readonly containerId?: string;
  readonly healthy?: boolean;
  readonly exitCode?: number;
  /** The manifest a build pushed (ADR 0030). */
  readonly imageDigest?: string;
  /** The archive a backup sent to its bucket (ADR 0038). */
  readonly transfer?: SentArchive;
  /** The tables that a backup or a restore counted, when it could. */
  readonly tables?: number;
  /**
   * Why an unsuccessful action ended as it did, as a code. The text an agent sent never comes
   * this far: a deployment's failure message is built from the code.
   */
  readonly reason?: ActionReason | null;
  /** When its action ended. */
  readonly endedAt?: Date;
}

export interface PipelineContext {
  readonly deployment: DeploymentRecord;
  readonly application: {
    readonly id: string;
    readonly name: string;
    readonly environmentId: string;
    /** Its environment's zone, `<env>.<project>.internal`: the search domain on a routed network. */
    readonly zone?: string;
  };
  readonly release: {
    readonly id: string;
    readonly number: number;
    /** The image as the release names it: for a build, the tag it pushes (ADR 0030). */
    readonly image: string;
    /** Digest-pinned image, once resolved (M3.4c2) or built. */
    readonly pinnedImage: string | null;
    readonly config: ShipkeepConfig;
    /** The commit a Git application's release was read at, and is built from. */
    readonly commitSha: string | null;
  };
  /** Replicas of this release, once placed. */
  readonly allocations: readonly Allocation[];
  /**
   * Replicas of the release currently serving; drained once the switch succeeded. For a stop
   * (`deployment.plan.stop`) or a maintenance change (`deployment.plan.maintenance`), every placed
   * replica of the application, and `allocations` is empty.
   */
  readonly previous: readonly Allocation[];
  /**
   * Those of `previous` that serve: the replicas of its newest release. A release whose draining
   * failed leaves its older ones placed, stopped or not: a `recreate` deployment that ends before
   * its switch starts the serving ones again, and only those (ADR 0038).
   */
  readonly serving: readonly Allocation[];
  /** What the replicas of that release that have a route answer when they are healthy, if known. */
  readonly servingHealth: HealthPlan | null;
  /** The release's volumes, on the server of its one replica (ADR 0038). */
  readonly volumes: readonly ReleaseVolume[];
  /**
   * A backup keeps the replicas that serve paused while it reads a volume, 15 minutes at most: their
   * server refuses to stop them, and they answer nobody (ADR 0038, section 6).
   */
  readonly paused?: boolean;
  /** Outcomes of this deployment's agent actions, by idempotency key. */
  readonly steps: ReadonlyMap<string, StepOutcome>;
}

/** An agent action the pipeline needs, keyed for idempotent enqueueing (one per node and key). */
export type PipelineStep = { readonly key: string; readonly nodeId: string } & (
  | {
      readonly kind: 'ensure_network';
      readonly network: string;
      /** A routed network's /27 (ADR 0034); absent for a network whose subnet Docker chooses. */
      readonly subnet?: string;
    }
  | { readonly kind: 'pull_image'; readonly image: string }
  | {
      readonly kind: 'ensure_volume';
      readonly volume: string;
      readonly labels: Readonly<Record<string, string>>;
      /** The server made it before: it creates nothing in its place (ADR 0038, section 1). */
      readonly mustExist: boolean;
    }
  | {
      readonly kind: 'restore_volume';
      readonly volume: string;
      /** The restore whose backup fills it (ADR 0038, section 7). */
      readonly restoreId: string;
    }
  | {
      readonly kind: 'build_image';
      /** What builds the image (ADR 0030). */
      readonly builder: 'dockerfile' | 'railpack' | 'nixpacks';
      /** The tag the build pushes; its repository is the application's in the registry. */
      readonly target: string;
      readonly commit: string;
      readonly context: string;
      /** The Dockerfile's path, for a Dockerfile build; empty for Railpack and Nixpacks. */
      readonly dockerfile: string;
      /** The Dockerfile's stage to build; empty for its last one, and for Railpack and Nixpacks. */
      readonly stage: string;
      readonly args: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'run_release_task';
      readonly container: ContainerPlan;
      readonly timeoutMs: number;
    }
  | { readonly kind: 'create_container'; readonly container: ContainerPlan }
  | { readonly kind: 'start_container'; readonly containerId: string }
  | {
      readonly kind: 'health_check';
      readonly containerId: string;
      readonly health: HealthPlan;
      readonly deadlineMs: number;
    }
  | {
      readonly kind: 'upsert_route';
      readonly routeId: string;
      readonly hosts: readonly string[];
      readonly tls: Route['tls'];
      readonly upstreams: readonly { readonly container: string; readonly port: number }[];
      readonly drainMs: number;
      /** Serve the agent's maintenance page instead of upstreams, which are then empty. */
      readonly maintenance?: boolean;
    }
  | { readonly kind: 'remove_route'; readonly routeId: string; readonly drainMs: number }
  | { readonly kind: 'stop_container'; readonly container: string; readonly timeoutMs: number }
  | { readonly kind: 'remove_container'; readonly container: string }
);

export type PipelineDecision =
  | { readonly kind: 'done' }
  /** Resolve the release image to a digest and record it (M3.4c2). */
  | { readonly kind: 'resolve_image' }
  /** Record the digest the release's build pushed (ADR 0030). */
  | { readonly kind: 'record_build'; readonly digest: string }
  /** Place this many replicas and store the allocations (SPEC 6). */
  | { readonly kind: 'place'; readonly replicas: number }
  /** Record the volumes the release declares on its server: new ones, detached ones (ADR 0038). */
  | { readonly kind: 'claim_volumes'; readonly nodeId: string }
  /** Record that the server has every volume of the release: from now on they must exist. */
  | { readonly kind: 'volumes_made' }
  /** Record that the server has the data of every volume the deployment restores. */
  | { readonly kind: 'volumes_restored' }
  /** Enqueue these actions (already-enqueued keys are no-ops); no steps means wait. */
  | { readonly kind: 'run'; readonly steps: readonly PipelineStep[] }
  /** The current stage is complete: move the aggregate to its next state. */
  | { readonly kind: 'advance' }
  | { readonly kind: 'fail'; readonly reason: string }
  /** A `recreate` deployment has put the previous release back, or gave up and says so. */
  | { readonly kind: 'restored'; readonly problem: string | null };

type Progress =
  | { readonly status: 'done' }
  | { readonly status: 'pending'; readonly steps: readonly PipelineStep[] }
  | { readonly status: 'failed'; readonly reason: string };

const IN_FLIGHT: ReadonlySet<StepState> = new Set(['queued', 'pending', 'running']);
/** An action that may still act on its server, or undo what it did. */
const UNSETTLED: ReadonlySet<StepState> = new Set([...IN_FLIGHT, 'compensating']);
/** The steps that start or stop a container, or change a route. */
const ACTING: ReadonlySet<string> = new Set(['page', 'stop', 'task', 'create', 'start', 'route']);
/** How many refusals of one step a restoration takes before it gives up on it. */
const MAX_REFUSALS = 5;
const MAX_DRAIN_MS = 5 * 60_000;
const STOP_TIMEOUT_MS = 10_000;
const HEALTH_GRACE_MS = 2 * 60_000;
const MAX_HEALTH_DEADLINE_MS = 30 * 60_000;
const DEFAULT_RELEASE_TIMEOUT_MS = 10 * 60_000;

/**
 * The next thing a deployment needs (SPEC 5.1), as a pure function of what was observed. The
 * worker applies the decision and calls it again whenever an action finishes, so every stage is
 * resumable after a restart and a failure at any point stops before routing changes.
 */
export function plan(context: PipelineContext): PipelineDecision {
  const { deployment, release } = context;
  if (isFinished(deployment.state))
    return deployment.restoring ? restorePrevious(context) : { kind: 'done' };
  const failure = failedStep(context);
  if (failure) return { kind: 'fail', reason: failure };
  switch (deployment.state) {
    case 'queued':
      // A stop or a maintenance change starts nothing, so it needs no image: it must work when
      // the registry is down. A build makes its image.
      return deployment.plan.stop ||
        deployment.plan.maintenance ||
        deployment.plan.build ||
        release.pinnedImage
        ? { kind: 'advance' }
        : { kind: 'resolve_image' };
    case 'building':
      return decide(context, build(context));
    case 'built':
      return { kind: 'advance' };
    case 'stopping':
      return decide(context, stopPrevious(context));
    case 'releasing':
      return decide(context, releaseTask(context));
    case 'scheduling':
      return context.allocations.length ? { kind: 'advance' } : place(context);
    case 'starting':
      return decide(context, all(context.allocations.map((a) => replica(context, a))));
    case 'health_checking':
      return decide(context, all(context.allocations.map((a) => health(context, a))));
    case 'switching':
      return decide(
        context,
        deployment.plan.maintenance ? maintenanceRoutes(context) : switchRoutes(context),
      );
    case 'draining':
      return decide(context, drain(context));
    default:
      return { kind: 'done' };
  }
}

/**
 * Best-effort cleanup after a failure (SPEC 5.1): restore the previous upstreams when the switch
 * was interrupted, and remove the new replicas unless they already serve traffic.
 */
export function recovery(context: PipelineContext, routing: RoutingOutcome): PipelineStep[] {
  if (routing === 'new_release_serving') return [];
  const steps: PipelineStep[] = [];
  if (routing === 'restore_previous') {
    const added = byNode(context.allocations);
    // Leaving maintenance was interrupted: the page goes back on every node, as it was.
    const page = context.deployment.plan.maintenance === 'leave';
    for (const { nodeId, route, replicas } of before(context)) {
      const step = restoreRoute(context, nodeId, route, page ? [] : replicas);
      steps.push(page ? { ...step, maintenance: true } : step);
    }
    // A node the switch may have routed loses that route when it had none before: it hosts only
    // new replicas, or nothing was routed there before this deployment.
    for (const nodeId of added.keys())
      if (!routeBefore(context, nodeId)) steps.push(unrouteNew(context, nodeId));
  }
  return [...steps, ...createdReplicas(context)];
}

/**
 * A `recreate` deployment on its way to the release command (ADR 0038): the new release is placed
 * and its image pulled while the previous one still serves; the maintenance page takes the routes
 * once the requests under way have drained; then every previous replica stops. They are kept, and
 * removed once the new release serves. The release's volumes are ready before anything stops.
 */
function stopPrevious(context: PipelineContext): Progress | PipelineDecision {
  const image = context.release.pinnedImage;
  if (!image) return { status: 'failed', reason: 'The image is not resolved.' };
  if (!context.allocations.length) return place(context);
  const prepared = all(
    context.allocations.map(
      (allocation) =>
        networkWait(context, allocation, `net:${allocation.nodeId}`) ??
        chain(context, prepare(context, allocation, image)),
    ),
  );
  if (prepared.status !== 'done') return prepared;
  const stored = ensureVolumes(context);
  if (!('status' in stored) || stored.status !== 'done') return stored;
  if (context.paused) return { status: 'pending', steps: [] };
  const pages = all(
    routed(context.serving).map(({ nodeId, route }) =>
      chain(context, [
        {
          kind: 'upsert_route',
          key: key(context, `page:${nodeId}`),
          nodeId,
          routeId: context.application.id,
          ...route,
          upstreams: [],
          drainMs: drainMs(context),
          maintenance: true,
        },
      ]),
    ),
  );
  if (pages.status !== 'done') return pages;
  return all(context.previous.map((replica) => chain(context, [stopReplica(context, replica)])));
}

/**
 * The release's volumes on the server of its one replica: recorded first, then made in Docker,
 * then recorded as made, before any container writes to them. Those that a restore fills then get
 * their data.
 */
function ensureVolumes(context: PipelineContext): Progress | PipelineDecision {
  const nodeId = context.allocations[0]?.nodeId;
  if (!nodeId) return { status: 'done' };
  if (context.volumes.some((volume) => volume.dockerName === null))
    return { kind: 'claim_volumes', nodeId };
  const ensured = chain(
    context,
    context.volumes.map((volume) => ({
      kind: 'ensure_volume',
      key: key(context, `volume:${volume.name}`),
      nodeId,
      volume: volume.dockerName ?? '',
      labels: {
        'shipkeep.application': context.application.id,
        'shipkeep.volume': volume.name,
      },
      mustExist: volume.made,
    })),
  );
  if (ensured.status !== 'done') return ensured;
  if (context.volumes.some((volume) => !volume.made)) return { kind: 'volumes_made' };
  const restoring = context.volumes.flatMap((volume) =>
    volume.restoreId ? [{ ...volume, restoreId: volume.restoreId }] : [],
  );
  if (!restoring.length) return ensured;
  // One after the other, as its server does them: the previous release serves meanwhile.
  const filled = chain(
    context,
    restoring.map(({ name, dockerName, restoreId }) => ({
      kind: 'restore_volume',
      key: key(context, `data:${name}`),
      nodeId,
      volume: dockerName ?? '',
      restoreId,
    })),
  );
  return filled.status === 'done' ? { kind: 'volumes_restored' } : filled;
}

/**
 * Puts the previous release back after a `recreate` deployment that failed or was cancelled before
 * its switch was over (ADR 0038), from what its steps did, so that it resumes after any restart:
 * 1. the actions under way end: one could still start a container of the new release;
 * 2. the new release goes: its routes where nothing was routed before, its task, its replicas;
 * 3. the previous replicas that were asked to stop start again;
 * 4. their health is checked while the page still shows, since they take a moment to answer;
 * 5. their routes come back, on the servers that were asked for the page, healthy or not.
 * Each waits for the one before it, so the two releases never run together.
 */
function restorePrevious(context: PipelineContext): PipelineDecision {
  const asked = (step: string) => context.steps.has(key(context, step));
  for (const [stepKey, { state }] of context.steps)
    if (UNSETTLED.has(state) && ACTING.has(stepName(context, stepKey) ?? ''))
      return { kind: 'run', steps: [] };

  const removed = attempt(context, [
    ...[...byNode(context.allocations).keys()]
      .filter((nodeId) => asked(`route:${nodeId}`) && !asked(`page:${nodeId}`))
      .map((nodeId) => unrouteNew(context, nodeId)),
    ...interruptedTask(context),
    ...createdReplicas(context),
  ]);
  if (removed.steps) return { kind: 'run', steps: removed.steps };
  // The new release may still run: starting the previous one beside it could be worse.
  if (removed.refused.size) return { kind: 'restored', problem: NOT_RESTORED };

  const restart = (replica: Allocation) => key(context, `restart:${replica.container}`);
  const restarted = attempt(
    context,
    context.serving
      .filter((replica) => asked(`stop:${replica.container}`))
      .map((replica) => ({
        kind: 'start_container',
        key: restart(replica),
        nodeId: replica.nodeId,
        containerId: replica.container,
      })),
  );
  if (restarted.steps) return { kind: 'run', steps: restarted.steps };

  // The replicas that came back serve, also when another one did not.
  const back = context.serving.filter(
    (replica) => !restarted.refused.has(restart(replica)) && asked(`page:${replica.nodeId}`),
  );
  // One that never stopped answers already, and its health check would start by waiting.
  const checks = healthChecks(
    context,
    back.filter((replica) => asked(`stop:${replica.container}`)),
  );
  const unasked = checks.filter((step) => !context.steps.has(step.key));
  if (unasked.length) return { kind: 'run', steps: unasked };
  // Only its end counts: a release that does not answer serves as it did before.
  if (checks.some((step) => UNSETTLED.has(context.steps.get(step.key)?.state ?? 'queued')))
    return { kind: 'run', steps: [] };

  const answering = attempt(
    context,
    routed(back).map(({ nodeId, route, replicas }) =>
      restoreRoute(context, nodeId, route, replicas),
    ),
  );
  if (answering.steps) return { kind: 'run', steps: answering.steps };
  const problem = restarted.refused.size || answering.refused.size ? NOT_RESTORED : null;
  return { kind: 'restored', problem };
}

/** One health check per replica that started again, as its own deployment made it. */
function healthChecks(context: PipelineContext, back: readonly Allocation[]): PipelineStep[] {
  const health = context.servingHealth;
  if (!health) return [];
  return back.map((replica) => ({
    kind: 'health_check',
    key: key(context, `recheck:${replica.container}`),
    nodeId: replica.nodeId,
    containerId: replica.container,
    health,
    deadlineMs: healthDeadlineMs(health),
  }));
}

const NOT_RESTORED =
  'The previous release could not be put back: check its server, then deploy again.';

/**
 * Asks for each step until it succeeds. One its server was too late for (`expired`, after it was
 * out of reach) is asked again without limit, one it refused `MAX_REFUSALS` times, each time under
 * a new key. `steps` holds what is left to ask, or nothing while the servers work, and is absent
 * once every step has succeeded or been given up, by key in `refused`.
 */
function attempt(
  context: PipelineContext,
  wanted: readonly PipelineStep[],
): { readonly steps?: readonly PipelineStep[]; readonly refused: ReadonlySet<string> } {
  const refused = new Set<string>();
  const missing: PipelineStep[] = [];
  let waiting = false;
  for (const step of wanted) {
    let refusals = 0;
    for (let round = 1; ; round++) {
      const next = round === 1 ? step.key : `${step.key}:r${String(round)}`;
      const state = context.steps.get(next)?.state;
      if (state === 'succeeded') break;
      if (refusals === MAX_REFUSALS) {
        refused.add(step.key);
        break;
      }
      if (state === undefined) missing.push({ ...step, key: next });
      if (state === undefined || UNSETTLED.has(state)) {
        waiting = true;
        break;
      }
      if (state !== 'expired') refusals++;
    }
  }
  return waiting ? { steps: missing, refused } : { refused };
}

/** The release task's container, when no one knows that the task ended and left nothing. */
function interruptedTask(context: PipelineContext): PipelineStep[] {
  const state = context.steps.get(key(context, 'task'))?.state;
  const first = context.allocations.find((allocation) => allocation.index === 0);
  if (!first || (state !== 'failed' && state !== 'expired')) return [];
  const container = containerName(context.application, context.release.number, 'release');
  return [
    {
      kind: 'remove_container',
      key: key(context, `remove:${container}`),
      nodeId: first.nodeId,
      container,
    },
  ];
}

/** The new replicas that were created. They never served, so a forced removal loses nothing. */
function createdReplicas(context: PipelineContext): PipelineStep[] {
  return context.allocations
    .filter(
      ({ index }) =>
        context.steps.get(key(context, `create:${String(index)}`))?.state === 'succeeded',
    )
    .map((allocation) => ({
      kind: 'remove_container',
      key: key(context, `cleanup:${String(allocation.index)}`),
      nodeId: allocation.nodeId,
      container: allocation.container,
    }));
}

/** Removes the route a switch added on a server where nothing was routed before. */
function unrouteNew(context: PipelineContext, nodeId: string): PipelineStep {
  return {
    kind: 'remove_route',
    key: key(context, `unroute-new:${nodeId}`),
    nodeId,
    routeId: context.application.id,
    drainMs: 0,
  };
}

/** The route these replicas have on a server; none when nothing is routed there. */
function routeOn(replicas: readonly Allocation[], nodeId: string): Route | undefined {
  const route = replicas.find((replica) => replica.nodeId === nodeId)?.route;
  return route?.hosts.length ? route : undefined;
}

/**
 * What a server routed before this deployment: the route of the release that serves there or,
 * where only an older one is left, of that one.
 */
function routeBefore(context: PipelineContext, nodeId: string): Route | undefined {
  return routeOn([...context.serving, ...context.previous], nodeId);
}

/** The servers that had a route before this deployment, each with the replicas it then held. */
function before(context: PipelineContext) {
  return routed(context.previous, (nodeId) => routeBefore(context, nodeId));
}

/** The servers of these replicas that have a route, each with the replicas it holds. */
function routed(
  replicas: readonly Allocation[],
  routeOf = (nodeId: string) => routeOn(replicas, nodeId),
): { nodeId: string; route: Route; replicas: readonly Allocation[] }[] {
  return [...byNode(replicas)].flatMap(([nodeId, there]) => {
    const route = routeOf(nodeId);
    return route ? [{ nodeId, route, replicas: there }] : [];
  });
}

/** The route as it was: the previous release's, not this release's (issue #485). */
function restoreRoute(
  context: PipelineContext,
  nodeId: string,
  route: Route,
  replicas: readonly Allocation[],
): Extract<PipelineStep, { kind: 'upsert_route' }> {
  return {
    kind: 'upsert_route',
    key: key(context, `restore:${nodeId}`),
    nodeId,
    routeId: context.application.id,
    ...route,
    upstreams: replicas.map((replica) => ({ container: replica.container, port: replica.port })),
    drainMs: 0,
  };
}

function stopReplica(context: PipelineContext, replica: Allocation): PipelineStep {
  return {
    kind: 'stop_container',
    key: key(context, `stop:${replica.container}`),
    nodeId: replica.nodeId,
    container: replica.container,
    timeoutMs: STOP_TIMEOUT_MS,
  };
}

function decide(context: PipelineContext, progress: Progress | PipelineDecision): PipelineDecision {
  if ('kind' in progress) return progress;
  if (progress.status === 'failed') return { kind: 'fail', reason: progress.reason };
  if (progress.status === 'done') return { kind: 'advance' };
  // Keep each key once: replicas on one node share its network and image pull.
  const steps = new Map(progress.steps.map((step) => [step.key, step]));
  return { kind: 'run', steps: [...steps.values()] };
}

function place(context: PipelineContext): PipelineDecision {
  const replicas = context.release.config.scale?.replicas ?? 1;
  // Refused on save too: this holds for a release made before that (ADR 0038, one writer).
  if (replicas > 1 && context.volumes.length)
    return {
      kind: 'fail',
      reason: 'An application with volumes runs one replica: set scale.replicas to 1.',
    };
  return { kind: 'place', replicas };
}

/**
 * A Git application's build (ADR 0030): on the server of its first replica, placed first, at the
 * release's commit, pushing the release's tag. Its digest becomes the release's.
 */
function build(context: PipelineContext): Progress | PipelineDecision {
  if (context.release.pinnedImage) return { status: 'done' };
  const first = context.allocations.at(0);
  if (!first) return place(context);
  const commit = context.release.commitSha;
  if (!commit) return { status: 'failed', reason: 'The release names no commit to build.' };
  const config = context.release.config.build;
  const builder =
    config?.type === 'railpack' || config?.type === 'nixpacks' ? config.type : 'dockerfile';
  const step: PipelineStep = {
    kind: 'build_image',
    key: key(context, 'build'),
    nodeId: first.nodeId,
    builder,
    target: context.release.image,
    commit,
    context: repositoryPath(config?.context),
    // Railpack and Nixpacks write their own build: they take no Dockerfile.
    dockerfile: builder === 'dockerfile' ? repositoryPath(config?.dockerfile) || 'Dockerfile' : '',
    stage: builder === 'dockerfile' ? (config?.target ?? '') : '',
    args: Object.fromEntries(
      Object.entries(config?.args ?? {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
  };
  const progress = chain(context, [step]);
  if (progress.status !== 'done') return progress;
  const digest = context.steps.get(step.key)?.imageDigest;
  if (!digest) return { status: 'failed', reason: 'The build answered no image digest.' };
  return { kind: 'record_build', digest };
}

function releaseTask(context: PipelineContext): Progress | PipelineDecision {
  const first = context.allocations.at(0);
  if (!first) return place(context);
  const image = context.release.pinnedImage;
  if (!image) return { status: 'failed', reason: 'The image is not resolved.' };
  const wait = networkWait(context, first, 'task');
  if (wait) return wait;
  return chain(context, [
    ...prepare(context, first, image),
    {
      kind: 'run_release_task',
      key: key(context, 'task'),
      nodeId: first.nodeId,
      // On a routed network the task takes the first replica's address: the agent removes the
      // task before the step ends, and the replica is created only once it has succeeded.
      container: plannedContainer(
        context,
        image,
        containerName(context.application, context.release.number, 'release'),
        true,
        first,
      ),
      timeoutMs: durationMs(context.release.config.release?.timeout, DEFAULT_RELEASE_TIMEOUT_MS),
    },
  ]);
}

/** How long a replica waits for its server to hold a set that names its network (ADR 0034). */
export const NETWORK_WAIT_MS = 10 * 60_000;

export const NETWORK_NOT_NAMED =
  "The server did not apply the private network set that names this environment's network within 10 minutes. Its agent may refuse it: the server's page says why it cannot serve routed networks.";

/**
 * A replica on a routed network waits until its server holds a private network set that names
 * the network's /27: the agent creates no routed network its set does not name (ADR 0034). The
 * wait is over once `step` was asked for.
 */
function networkWait(
  context: PipelineContext,
  { routed }: Allocation,
  step: string,
): Progress | undefined {
  if (!routed || routed.named || context.steps.has(key(context, step))) return undefined;
  return routed.waitedOut
    ? { status: 'failed', reason: NETWORK_NOT_NAMED }
    : { status: 'pending', steps: [] };
}

function replica(context: PipelineContext, allocation: Allocation): Progress {
  const image = context.release.pinnedImage;
  if (!image) return { status: 'failed', reason: 'The image is not resolved.' };
  const create = key(context, `create:${String(allocation.index)}`);
  const wait = networkWait(context, allocation, `create:${String(allocation.index)}`);
  if (wait) return wait;
  const prepared = chain(context, [
    ...prepare(context, allocation, image),
    {
      kind: 'create_container',
      key: create,
      nodeId: allocation.nodeId,
      container: plannedContainer(context, image, allocation.container, false, allocation),
    },
  ]);
  if (prepared.status !== 'done') return prepared;
  const containerId = context.steps.get(create)?.containerId;
  if (!containerId) return { status: 'failed', reason: 'The agent returned no container id.' };
  return chain(context, [
    {
      kind: 'start_container',
      key: key(context, `start:${String(allocation.index)}`),
      nodeId: allocation.nodeId,
      containerId,
    },
  ]);
}

function health(context: PipelineContext, allocation: Allocation): Progress {
  const probe = healthPlan(context.release.config, allocation.route.hosts.length > 0);
  if (!probe) return { status: 'done' };
  const containerId = context.steps.get(
    key(context, `create:${String(allocation.index)}`),
  )?.containerId;
  if (!containerId) return { status: 'failed', reason: 'The agent returned no container id.' };
  return chain(context, [
    {
      kind: 'health_check',
      key: key(context, `health:${String(allocation.index)}`),
      nodeId: allocation.nodeId,
      containerId,
      health: probe,
      deadlineMs: healthDeadlineMs(probe),
    },
  ]);
}

function healthDeadlineMs(health: HealthPlan): number {
  return Math.min(health.startPeriodMs + HEALTH_GRACE_MS, MAX_HEALTH_DEADLINE_MS);
}

function switchRoutes(context: PipelineContext): Progress {
  return all(
    routed(context.allocations).map(({ nodeId, route, replicas }) =>
      chain(context, [
        {
          kind: 'upsert_route',
          key: key(context, `route:${nodeId}`),
          nodeId,
          routeId: context.application.id,
          ...route,
          upstreams: replicas.map((replica) => ({
            container: replica.container,
            port: replica.port,
          })),
          drainMs: drainMs(context),
        },
      ]),
    ),
  );
}

/**
 * Entering maintenance puts the agent's page on the route of every node that hosts a replica,
 * once the requests they serve have drained; leaving it puts the replicas back (ADR 0025). The
 * replicas keep running either way. Keys match `switchRoutes`, so a cancellation restores the
 * routes the same way.
 */
function maintenanceRoutes(context: PipelineContext): Progress {
  const entering = context.deployment.plan.maintenance === 'enter';
  return all(
    before(context).map(({ nodeId, route, replicas }) =>
      chain(context, [
        {
          kind: 'upsert_route',
          key: key(context, `route:${nodeId}`),
          nodeId,
          routeId: context.application.id,
          ...route,
          upstreams: entering
            ? []
            : replicas.map((replica) => ({ container: replica.container, port: replica.port })),
          // The page answers at once: leaving has nothing to drain.
          drainMs: entering ? drainMs(context) : 0,
          ...(entering ? { maintenance: true } : {}),
        },
      ]),
    ),
  );
}

function drain(context: PipelineContext): Progress {
  // The replicas of a stop: a deployment that replaces them waited before it stopped them.
  if (context.paused && context.deployment.plan.stop) return { status: 'pending', steps: [] };
  const serving = new Set(routed(context.allocations).map(({ nodeId }) => nodeId));
  const unrouted = [...byNode(context.previous).keys()]
    .filter((nodeId) => !serving.has(nodeId))
    .map((nodeId) =>
      chain(context, [
        {
          kind: 'remove_route',
          key: key(context, `unroute:${nodeId}`),
          nodeId,
          routeId: context.application.id,
          // With `recreate` it serves the maintenance page: nothing is under way.
          drainMs: context.deployment.plan.recreate ? 0 : drainMs(context),
        },
      ]),
    );
  const stops = context.previous.map((replica) =>
    chain(context, [
      stopReplica(context, replica),
      // Stopped replicas would pile up on disk; a rollback deploys new containers anyway.
      {
        kind: 'remove_container',
        key: key(context, `remove:${replica.container}`),
        nodeId: replica.nodeId,
        container: replica.container,
      },
    ]),
  );
  return all([...unrouted, ...stops]);
}

/** The first step without a final outcome: missing ones are enqueued, running ones awaited. */
function chain(context: PipelineContext, steps: readonly PipelineStep[]): Progress {
  for (const step of steps) {
    const outcome = context.steps.get(step.key);
    if (!outcome) return { status: 'pending', steps: [step] };
    if (outcome.state !== 'succeeded') return { status: 'pending', steps: [] };
  }
  return { status: 'done' };
}

function all(progress: readonly Progress[]): Progress {
  const failed = progress.find((entry) => entry.status === 'failed');
  if (failed) return failed;
  const pending = progress.filter((entry) => entry.status === 'pending');
  if (!pending.length) return { status: 'done' };
  return { status: 'pending', steps: pending.flatMap((entry) => entry.steps) };
}

/** Any final, unsuccessful outcome of this deployment's actions stops it (SPEC 5.1). */
function failedStep(context: PipelineContext): string | undefined {
  for (const [stepKey, outcome] of context.steps) {
    const step = stepName(context, stepKey);
    if (step === undefined || IN_FLIGHT.has(outcome.state)) continue;
    if (outcome.state === 'succeeded') {
      if (outcome.exitCode !== undefined && outcome.exitCode !== 0)
        return `The release command exited with code ${String(outcome.exitCode)}.`;
      if (outcome.healthy === false) return 'A replica did not become healthy.';
      continue;
    }
    if (step === 'page' && outcome.reason === 'invalid_input') return AGENT_WITHOUT_PAGE;
    const pull = step === 'pull' && outcome.reason ? PULL_FAILURES[outcome.reason] : undefined;
    if (pull) return pull;
    const built = step === 'build' && outcome.reason ? BUILD_FAILURES[outcome.reason] : undefined;
    if (built) return built;
    const replica = outcome.reason ? REPLICA_FAILURES[outcome.reason] : undefined;
    if (replica) return replica;
    if (outcome.reason === 'image_volume_undeclared') return IMAGE_VOLUME_UNDECLARED;
    if (outcome.reason === 'container_name_taken') return CONTAINER_NAME_TAKEN;
    if (outcome.reason === 'volume_missing') return VOLUME_MISSING;
    const text = outcome.reason ? reasonText(outcome.reason) : null;
    return `Step ${step} ${outcome.state}${text ? `: ${text}` : '.'}`;
  }
  return undefined;
}

/** An agent from before the maintenance page (ADR 0025): it refuses a route without upstream. */
const AGENT_WITHOUT_PAGE =
  'The server refused the maintenance page, which visitors see while a recreate deployment replaces the release: its agent is too old. Update it, then deploy again.';

/** A read-only root refused because the image declares a volume nothing mounts (ADR 0022). */
const IMAGE_VOLUME_UNDECLARED =
  'The server did not create the container: the image declares a volume that the configuration does not mount, and with run.read_only_root Docker would give it an unbounded anonymous volume. Declare that path under volumes, or turn off run.read_only_root.';

/**
 * A create refused because another container holds the name. After a restore from a backup older
 * than the last deployment, a release number is reused (issue #501).
 */
const CONTAINER_NAME_TAKEN =
  'The server did not create the container: another container already has its name. After a restore from an older backup, it is likely the container of a deployment that the backup does not know, and each such deployment makes one more attempt fail: deploy again until one succeeds. That container then shows as untracked on the page of its server, where it can be removed once you have checked that it is no longer needed.';

/**
 * A volume the server made before and no longer has (ADR 0038, section 1). It is asked for before
 * the previous release stops, which keeps running if it can.
 */
const VOLUME_MISSING =
  'The server no longer has a volume of this application that it made before: its disk was replaced, or the volume was removed there. Nothing was stopped and nothing was started, since the application would start without its data. Restore the disk of that server, or give the volume another name in the configuration to start with it empty.';

/** What a failed pull says, by cause: what happened, in words that tell what to check. */
export const PULL_FAILURES: Partial<Record<ActionReason, string>> = {
  registry_denied:
    'The server could not pull the image: the registry refused it. The image is private, the stored credentials are wrong, or it does not exist.',
  image_not_found: 'The server could not pull the image: the registry does not have it.',
  registry_unreachable: 'The server could not pull the image: it could not reach the registry.',
  registry_untrusted:
    "The server could not pull the image: it does not trust the registry's certificate.",
  registry_rate_limited:
    'The server could not pull the image: the registry limits how many pulls it accepts, and this server reached the limit. Wait, then try again.',
  registry_unavailable:
    'The server could not pull the image: the registry answered with an error of its own. Try again in a few minutes.',
  disk_full: 'The server could not pull the image: its disk is full.',
  egress_unguarded:
    "The server refused to pull the image: its Docker daemon does not go through Shipkeep's egress proxy, which keeps a registry from reaching the server's own network. Run the server installer again with --migrate yes to restore it.",
};

/** Nothing answers on `run.port`, but the application does on another port (ADR 0039, section 4). */
function answersOn(port: number): string {
  return `A replica did not become healthy: nothing answers on run.port, but its container answers on port ${String(port)}. If that is the application, set run.port to ${String(port)} in shipkeep.yml, then deploy again.`;
}

/** Why a replica did not start or did not become healthy, by cause (SPEC 3.4). */
export const REPLICA_FAILURES: Partial<Record<ActionReason, string>> = {
  command_not_found:
    "A replica did not start: its command is not in the image. Check run.command in shipkeep.yml, or the image's own command.",
  command_not_executable:
    'A replica did not start: its command is a file it may not run. Make it executable in the image.',
  health_exited:
    'A replica stopped before it became healthy: its logs, on its application page, say why.',
  health_refused:
    'A replica did not become healthy: nothing answers on its port. Check that the application listens on run.port, on every address (0.0.0.0), not only 127.0.0.1. Give it a longer run.healthcheck.start_period if it starts slowly.',
  health_refused_80: answersOn(80),
  health_refused_3000: answersOn(3000),
  health_refused_4000: answersOn(4000),
  health_refused_4321: answersOn(4321),
  health_refused_5000: answersOn(5000),
  health_refused_8000: answersOn(8000),
  health_refused_8080: answersOn(8080),
  health_refused_8888: answersOn(8888),
  health_timeout:
    'A replica did not become healthy: its health check got no answer in time. Give it a longer run.healthcheck.start_period if it starts slowly.',
  health_not_found:
    'A replica did not become healthy: its health check path answered 404 Not Found. Check run.healthcheck.path in shipkeep.yml.',
  health_client_error:
    'A replica did not become healthy: its health check path answered with a 4xx status. The path must answer without signing in.',
  health_server_error:
    'A replica did not become healthy: its health check path answered with a 5xx status. Its logs, on its application page, say why.',
  health_no_port:
    'A replica could not be checked: its image exposes no single port. Set run.port in shipkeep.yml.',
  health_unsteady:
    'A replica did not become healthy in time: its health check passed, but not as many times in a row as run.healthcheck.healthy_threshold asks before its deadline.',
};

/** What a failed build says, by cause (ADR 0030). */
const BUILD_FAILURES: Partial<Record<ActionReason, string>> = {
  build_failed:
    "The build failed: its output, on this deployment's page, says why. Fix the Dockerfile or the repository, then deploy again.",
  build_timeout:
    'The build did not finish within its time limit. Make it faster, for example with a smaller context or cached layers, then deploy again.',
  build_no_room:
    "The server's disk has no room for the build: applications and databases come first. Free some space on that server, or choose another one, then deploy again.",
  // A single machine migrates through its control plane's installer (#569).
  builder_unavailable:
    "The server's builder does not answer. To add it, run the installer that set up the server again with --migrate yes: on a server, the command of its Servers page; on the machine of the control plane, the control plane's installer (docs/INSTALL.md, Upgrade). Otherwise, inspect journalctl -u shipkeep-build on that server.",
};

/**
 * The network and image a replica needs on its server. A replica with an address takes its
 * environment's routed network on its /27 (ADR 0034); the others, its plain network. The
 * replicas of one release on one server are all one or the other, so they share the key.
 */
function prepare(context: PipelineContext, allocation: Allocation, image: string): PipelineStep[] {
  const { nodeId, routed } = allocation;
  return [
    {
      kind: 'ensure_network',
      key: key(context, `net:${nodeId}`),
      nodeId,
      ...(routed
        ? {
            network: routedEnvironmentNetwork(context.application.environmentId),
            subnet: routed.subnet,
          }
        : { network: environmentNetwork(context.application.environmentId) }),
    },
    { kind: 'pull_image', key: key(context, `pull:${nodeId}`), nodeId, image },
  ];
}

function plannedContainer(
  context: PipelineContext,
  image: string,
  name: string,
  task: boolean,
  allocation: Allocation,
): ContainerPlan {
  const { routed } = allocation;
  const zone = context.application.zone;
  // Never without its data: every volume is there, or the container is not made.
  const volumes = context.volumes.map(({ dockerName, path }) => {
    if (dockerName === null) throw volumesNotThere();
    return { name: dockerName, path };
  });
  return containerPlan({
    config: context.release.config,
    image,
    name,
    network: routed
      ? routedEnvironmentNetwork(context.application.environmentId)
      : environmentNetwork(context.application.environmentId),
    labels: {
      'shipkeep.application': context.application.id,
      'shipkeep.release': context.release.id,
      'shipkeep.deployment': context.deployment.id,
    },
    task,
    volumes,
    ...(routed && zone ? { routed: { address: routed.address, zone } } : {}),
  });
}

function byNode(allocations: readonly Allocation[]): Map<string, Allocation[]> {
  const nodes = new Map<string, Allocation[]>();
  for (const allocation of [...allocations].sort((a, b) => a.index - b.index))
    nodes.set(allocation.nodeId, [...(nodes.get(allocation.nodeId) ?? []), allocation]);
  return nodes;
}

function drainMs(context: PipelineContext): number {
  return Math.min(durationMs(context.release.config.deploy?.drain_timeout, 30_000), MAX_DRAIN_MS);
}

/** The name of one of this deployment's steps, without what it is about: `stop` of `stop:sk-…`. */
function stepName(context: PipelineContext, stepKey: string): string | undefined {
  const prefix = key(context, '');
  return stepKey.startsWith(prefix) ? stepKey.slice(prefix.length).split(':')[0] : undefined;
}

/** Idempotency key of a deployment step: `d:<deployment>:<step>` (agent grammar, ≤ 128). */
export function key(context: PipelineContext, step: string): string {
  return `d:${context.deployment.id}:${step}`;
}
