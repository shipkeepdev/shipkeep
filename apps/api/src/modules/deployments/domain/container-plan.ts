import {
  cpuMillicores,
  DEFAULT_RESOURCES,
  durationInMs,
  type ShipkeepConfig,
  sizeInBytes,
} from '@shipkeep/config-schema';
import { InvalidInputError, type Resources } from '@shipkeep/domain';

/** What the pipeline asks an agent to run; the worker turns it into a proto `ContainerSpec`. */
export interface ContainerPlan {
  /** `^sk-[a-z0-9-]{1,60}$`, unique per node (application id suffix, release, replica). */
  readonly name: string;
  /** Digest-pinned image (`<name>@sha256:…`). */
  readonly image: string;
  /** Argv; empty keeps the image default. Never a shell string (SPEC 2.2). */
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Secret names; the worker injects their values at enqueue time, never the planner. */
  readonly secrets: readonly string[];
  /** Container port exposed on the Docker network only. */
  readonly port: number | null;
  readonly network: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  /** What the writable layer may reach; the agent stops a container above it (ADR 0022). */
  readonly diskBytes: number;
  /** A read-only root filesystem with a bounded tmpfs at /tmp (`run.read_only_root`). */
  readonly readOnlyRoot: boolean;
  readonly restart: 'always' | 'never';
  /** The application's volumes, by their name in Docker, and where each is mounted (ADR 0038). */
  readonly volumes: readonly { readonly name: string; readonly path: string }[];
  /**
   * On a routed network (ADR 0034): the address the control plane gave the container in its
   * environment's /27, and its DNS search domain, the environment's zone. Absent on any other.
   */
  readonly routed?: { readonly address: string; readonly zone: string };
}

/** The tmpfs at /tmp of a container with a read-only root (ADR 0022); it counts in its memory. */
export const READ_ONLY_TMP_BYTES = 64 * 2 ** 20;

export interface HealthPlan {
  /** HTTP path probed on `port` (SPEC 2: `run.healthcheck.path`); null to check that `port` opens. */
  readonly path: string | null;
  readonly port: number;
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly startPeriodMs: number;
  readonly healthyThreshold: number;
  /**
   * Failures in a row that end the check. Without one, the agent stops a check of a path after
   * three, and waits for a port until the deadline (port-check.ts, for an old agent).
   */
  readonly unhealthyThreshold?: number;
}

/** `0.5` or `500m` (SPEC 2) as whole millicores, at least one. Zero is refused, not unlimited. */
export function cpuMillis(value: string): number {
  const amount = cpuMillicores(value);
  // A positive amount below one millicore is one millicore: rounding must not remove the limit.
  return positive(amount > 0 ? Math.max(1, Math.round(amount)) : amount, 'cpu');
}

/** Kubernetes-style size (`512Mi`, `2G`, bare bytes) as bytes. Zero is refused, not unlimited. */
export function sizeBytes(value: string, what = 'memory'): number {
  return positive(sizeInBytes(value), what);
}

/** The disk budget of each container: `resources.disk`, or 1 GiB (ADR 0022). */
export function diskBudget(config: ShipkeepConfig): number {
  return sizeBytes(config.resources?.disk ?? DEFAULT_RESOURCES.disk, 'disk');
}

/**
 * The CPU and memory limit of each container of the application: what `resources` declares, and
 * `DEFAULT_RESOURCES` (one CPU, 512 MiB) for what it leaves out. A container never runs without
 * both, so one application cannot starve the others on its node. Placement reserves exactly
 * these values, the allocation records them and the agent enforces them.
 */
export function resourceLimits(config: ShipkeepConfig): Resources {
  return {
    cpuMillis: cpuMillis(config.resources?.cpu ?? DEFAULT_RESOURCES.cpu),
    memoryBytes: sizeBytes(config.resources?.memory ?? DEFAULT_RESOURCES.memory),
  };
}

/** Go-style duration (`30s`, `1m30s`, `500ms`) in milliseconds. */
export function durationMs(value: string | undefined, fallback: number): number {
  return value === undefined ? fallback : bounded(durationInMs(value), 'duration');
}

/** Docker network of an environment: one per environment and node. */
export function environmentNetwork(environmentId: string): string {
  return `sk-env-${environmentId.replace(/-/g, '')}`;
}

/**
 * The routed network of an environment on a node (ADR 0034), on its /27: a name of its own, so
 * that a deployment moves the environment's containers to it from the network above.
 */
export function routedEnvironmentNetwork(environmentId: string): string {
  return `${environmentNetwork(environmentId)}-routed`;
}

/** Container of replica `index` of release `number`, unique per node across environments. */
export function containerName(
  application: { readonly id: string; readonly name: string },
  release: number,
  index: number | 'release',
): string {
  const suffix = index === 'release' ? 'task' : String(index);
  return `sk-${application.name.slice(0, 24)}-${application.id.slice(-12)}-r${String(release)}-${suffix}`;
}

/** The release's replica or release-task container (SPEC 2: `run`, `release`, `resources`). */
export function containerPlan(input: {
  readonly config: ShipkeepConfig;
  readonly image: string;
  readonly name: string;
  readonly network: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly task: boolean;
  readonly volumes?: ContainerPlan['volumes'];
  readonly routed?: { readonly address: string; readonly zone: string };
}): ContainerPlan {
  const { config } = input;
  return {
    name: input.name,
    image: input.image,
    command: input.task ? [...(config.release?.command ?? [])] : [...(config.run?.command ?? [])],
    env: Object.fromEntries(
      Object.entries(config.env ?? {})
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    // A connection string holds a password: it travels and is hidden like a secret (ADR 0038).
    secrets: [
      ...new Set([...(config.secrets ?? []), ...(config.databases ?? []).map(({ env }) => env)]),
    ].sort(),
    port: input.task ? null : (config.run?.port ?? null),
    network: input.network,
    labels: input.labels,
    ...resourceLimits(config),
    diskBytes: diskBudget(config),
    readOnlyRoot: config.run?.read_only_root === true,
    restart: input.task ? 'never' : 'always',
    volumes: [...(input.volumes ?? [])],
    ...(input.routed ? { routed: { ...input.routed } } : {}),
  };
}

/**
 * What a replica must answer before it gets traffic: `run.healthcheck` or, for one that has a route
 * and no health check, that `run.port` opens (ADR 0039, section 4). Null when there is nothing to
 * wait for.
 */
export function healthPlan(config: ShipkeepConfig, hasRoute: boolean): HealthPlan | null {
  const check = config.run?.healthcheck;
  const port = config.run?.port;
  if (port === undefined) return null;
  if (check)
    return {
      path: check.path ?? null,
      port,
      intervalMs: durationMs(check.interval, 5_000),
      timeoutMs: durationMs(check.timeout, 2_000),
      startPeriodMs: durationMs(check.start_period, 0),
      healthyThreshold: check.healthy_threshold ?? 1,
      ...(check.unhealthy_threshold === undefined
        ? {}
        : { unhealthyThreshold: check.unhealthy_threshold }),
    };
  if (!hasRoute) return null;
  // Every deployment waits for it, and a port of this server answers in an instant or not at all.
  return {
    path: null,
    port,
    intervalMs: 1_000,
    timeoutMs: 1_000,
    startPeriodMs: 0,
    healthyThreshold: 1,
  };
}

function bounded(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new InvalidInputError('invalid_application_config', `The ${what} value is invalid.`);
  return value;
}

function positive(value: number, what: string): number {
  if (bounded(value, what) === 0)
    throw new InvalidInputError(
      'invalid_application_config',
      `The ${what} limit must be greater than zero.`,
    );
  return value;
}
