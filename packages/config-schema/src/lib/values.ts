import type { ShipkeepConfig } from '../gen/shipkeep-config.js';

import type { ConfigIssue } from './validate.js';

const SIZE_UNITS: Readonly<Record<string, number>> = {
  '': 1,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
};
const DURATION_UNITS: ReadonlyMap<string, number> = new Map([
  ['ms', 1],
  ['s', 1e3],
  ['m', 6e4],
  ['h', 3.6e6],
]);

/**
 * What the control plane can deploy (SPEC 2.2). The agent refuses a container above 256 CPUs or
 * 1 TiB, and Docker refuses a memory limit below 6 MiB. A disk budget is between 64 MiB and 1 TiB
 * (ADR 0022), and the size a volume is declared with between 64 MiB and 16 TiB, what an ext4 disk
 * holds (ADR 0038). `lib/config` holds the same numbers for the Go validator; the shared fixtures
 * keep the two in step.
 */
export const RESOURCE_RANGE = {
  maxCpuMillis: 256_000,
  minMemoryBytes: 6 * 2 ** 20,
  maxMemoryBytes: 2 ** 40,
  minDiskBytes: 64 * 2 ** 20,
  maxDiskBytes: 2 ** 40,
  minVolumeBytes: 64 * 2 ** 20,
  maxVolumeBytes: 16 * 2 ** 40,
} as const;

/** `0.5` or `500m` as millicores, which may be a fraction; NaN when it is not a CPU amount. */
export function cpuMillicores(text: string): number {
  const millis = /^([0-9]+)m$/.exec(text);
  const cores = /^([0-9]+(?:\.[0-9]+)?)$/.exec(text);
  return millis?.[1] ? Number(millis[1]) : cores?.[1] ? Number(cores[1]) * 1000 : NaN;
}

/** Kubernetes-style size (`512Mi`, `2G`, bare bytes) as bytes; NaN when it is not a size. */
export function sizeInBytes(text: string): number {
  const match = /^([0-9]+)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(text);
  const unit = SIZE_UNITS[match?.[2] ?? ''];
  return match?.[1] && unit ? Number(match[1]) * unit : NaN;
}

/** Go-style duration (`30s`, `1m30s`, `500ms`) in milliseconds; NaN when it is not a duration. */
export function durationInMs(text: string): number {
  if (!/^([0-9]+(ms|s|m|h))+$/.test(text)) return NaN;
  let total = 0;
  for (const [, amount, unit] of text.matchAll(/([0-9]+)(ms|s|m|h)/g))
    total += Number(amount) * (DURATION_UNITS.get(unit) ?? NaN);
  return total;
}

/** A volume's path as the agent takes it: no empty segment, no `.`, no slash at its end. */
export function volumePath(path: string): string {
  return `/${path
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/')}`;
}

/** What the agent refuses as a place to mount a volume (SPEC 3.3), once the path is read. */
const UNMOUNTABLE = /\.\.|^\/(?:proc|sys|dev|etc|run|var\/run)(?:\/|$)|^\/$/;

/** Volumes are found again by name, each at a path of its own, and have one writer (ADR 0038). */
function volumeIssues(config: ShipkeepConfig): ConfigIssue[] {
  const volumes = config.volumes ?? [];
  const issues: ConfigIssue[] = [];
  if (volumes.length && config.deploy?.strategy === 'rolling')
    issues.push({
      path: '/deploy/strategy',
      message:
        'must be recreate with volumes: two releases writing the same files would corrupt them',
    });
  const names = new Set<string>();
  // A read-only root already has its own /tmp (ADR 0022).
  const paths = new Set(config.run?.read_only_root ? ['/tmp'] : []);
  for (const [index, volume] of volumes.entries()) {
    const at = `/volumes/${String(index)}`;
    const path = volumePath(volume.path);
    if (names.has(volume.name))
      issues.push({ path: `${at}/name`, message: 'is already the name of another volume' });
    if (UNMOUNTABLE.test(path))
      issues.push({
        path: `${at}/path`,
        message: 'must be outside /proc, /sys, /dev, /etc, /run and /var/run',
      });
    else if (paths.has(path)) issues.push({ path: `${at}/path`, message: 'is already mounted' });
    const size = volume.size === undefined ? undefined : sizeInBytes(volume.size);
    if (
      size !== undefined &&
      !(size >= RESOURCE_RANGE.minVolumeBytes && size <= RESOURCE_RANGE.maxVolumeBytes)
    )
      issues.push({ path: `${at}/size`, message: 'must be between 64Mi and 16Ti' });
    names.add(volume.name);
    paths.add(path);
  }
  return issues;
}

/**
 * A variable has one source (ADR 0038): `env`, `secrets` or a database's connection string. Two of
 * one name would leave it to the container to choose.
 */
function variableIssues(config: ShipkeepConfig): ConfigIssue[] {
  const declared = new Map(Object.keys(config.env ?? {}).map((name) => [name, 'env']));
  const issues: ConfigIssue[] = [];
  const declare = (name: string, source: string, path: string) => {
    const first = declared.get(name);
    if (first) issues.push({ path, message: `is already declared in ${first}` });
    else declared.set(name, source);
  };
  for (const [index, name] of (config.secrets ?? []).entries())
    declare(name, 'secrets', `/secrets/${String(index)}`);
  for (const [index, { env }] of (config.databases ?? []).entries())
    declare(env, 'databases', `/databases/${String(index)}/env`);
  return issues;
}

/**
 * Problems the schema cannot express: values that are well formed and that the control plane
 * could never deploy, alone or together. Refusing them when a configuration is saved is better
 * than failing every deployment of it later.
 */
export function valueIssues(config: ShipkeepConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const { cpu, memory, disk } = config.resources ?? {};
  if (cpu !== undefined) {
    const millis = cpuMillicores(cpu);
    if (!(millis > 0 && millis <= RESOURCE_RANGE.maxCpuMillis))
      issues.push({ path: '/resources/cpu', message: 'must be at most 256 CPUs' });
  }
  if (memory !== undefined) {
    const bytes = sizeInBytes(memory);
    if (!(bytes >= RESOURCE_RANGE.minMemoryBytes && bytes <= RESOURCE_RANGE.maxMemoryBytes))
      issues.push({ path: '/resources/memory', message: 'must be between 6Mi and 1Ti' });
  }
  if (disk !== undefined) {
    const bytes = sizeInBytes(disk);
    if (!(bytes >= RESOURCE_RANGE.minDiskBytes && bytes <= RESOURCE_RANGE.maxDiskBytes))
      issues.push({ path: '/resources/disk', message: 'must be between 64Mi and 1Ti' });
  }
  // One writer (ADR 0038): a volume lives on one server, and one container at a time writes to it.
  if ((config.volumes?.length ?? 0) > 0 && (config.scale?.replicas ?? 1) > 1)
    issues.push({
      path: '/scale/replicas',
      message: 'must be 1 with volumes: two containers writing the same files would corrupt them',
    });
  issues.push(...volumeIssues(config), ...variableIssues(config));
  // Every duration the deployment pipeline reads. A value it cannot count would fail there.
  const check = config.run?.healthcheck;
  const durations: readonly (readonly [string, string | undefined])[] = [
    ['/run/healthcheck/interval', check?.interval],
    ['/run/healthcheck/timeout', check?.timeout],
    ['/run/healthcheck/start_period', check?.start_period],
    ['/release/timeout', config.release?.timeout],
    ['/deploy/drain_timeout', config.deploy?.drain_timeout],
  ];
  for (const [path, value] of durations)
    if (value !== undefined && !Number.isSafeInteger(durationInMs(value)))
      issues.push({ path, message: 'is too long to be counted' });
  if (check) issues.push(...healthCheckIssues(check));
  return issues;
}

/** What the agent takes of each time of a health check, in milliseconds and in words (SPEC 3.3). */
const HEALTH_CHECK_RANGES = [
  ['interval', 1_000, 60_000, 'must be between 1s and 1m'],
  ['timeout', 100, 60_000, 'must be between 100ms and 1m'],
  ['start_period', 0, 600_000, 'must be between 0s and 10m'],
] as const;

/**
 * A health check that the agent would refuse at every deployment: a time outside its range, or a
 * probe that could still wait for its answer when the next one is due. It probes every 5 s and waits
 * 2 s unless told otherwise.
 */
function healthCheckIssues(
  check: NonNullable<NonNullable<ShipkeepConfig['run']>['healthcheck']>,
): ConfigIssue[] {
  const outside = HEALTH_CHECK_RANGES.flatMap(([field, min, max, message]) => {
    const ms = durationInMs(check[field] ?? '1s');
    // One too long to be counted is said already.
    return !Number.isSafeInteger(ms) || (ms >= min && ms <= max)
      ? []
      : [{ path: `/run/healthcheck/${field}`, message }];
  });
  if (outside.length) return outside;
  const interval = durationInMs(check.interval ?? '5s');
  const timeout = durationInMs(check.timeout ?? '2s');
  if (!Number.isSafeInteger(interval) || !Number.isSafeInteger(timeout) || timeout <= interval)
    return [];
  return [
    check.timeout === undefined
      ? {
          path: '/run/healthcheck/interval',
          message: 'must be at least the timeout, 2s by default',
        }
      : {
          path: '/run/healthcheck/timeout',
          message: 'must be at most the interval, 5s by default',
        },
  ];
}
