import { type Deployment } from '../delivery/delivery-api';
import { type FleetNode } from '../fleet/fleet-api';

/** Status colors of the design. */
export const GREEN = 'oklch(0.78 0.13 155)';
export const AMBER = 'oklch(0.80 0.12 80)';
export const RED = 'oklch(0.68 0.17 25)';
export const BLUE = 'oklch(0.72 0.13 250)';
export const GREY = '#7C7C85';

export interface Status {
  /** English source text. */
  readonly label: string;
  readonly color: string;
}

/**
 * True when this deployment left its application serving: it succeeded, and was neither a stop
 * nor the start of a maintenance, which shows visitors a page instead (ADR 0025).
 */
export function leftLive(
  deployment:
    | (Pick<Deployment, 'state' | 'stop'> & { readonly maintenance?: Deployment['maintenance'] })
    | undefined,
): boolean {
  return (
    deployment?.state === 'succeeded' && !deployment.stop && deployment.maintenance !== 'enter'
  );
}

/** What an application does now, with how its last deployment ended when that tells another story. */
export interface ApplicationStatus extends Status {
  /** The label of the last deployment's outcome, when the release that serves comes from before it. */
  readonly last: string | null;
}

/**
 * What an application does now, from its deployments, newest first. One under way says what it
 * does. Otherwise the release that serves, the latest success, says whether the application is
 * live, stopped or in maintenance: a deployment cancelled, failed or rolled back after it changed
 * nothing, and only shows as the last outcome. With no success yet, the latest outcome is all.
 */
export function applicationStatus(
  deployments: readonly (Pick<Deployment, 'state'> & {
    readonly stop?: boolean;
    readonly maintenance?: Deployment['maintenance'];
    readonly recreate?: boolean;
  })[],
): ApplicationStatus | null {
  const latest = deployments.at(0);
  if (!latest) return null;
  const outcome = deploymentStatus(latest.state, latest.stop, latest.maintenance);
  const finished = ['succeeded', 'failed', 'cancelled', 'rolled_back'].includes(latest.state);
  const serving = deployments.find((deployment) => deployment.state === 'succeeded');
  if (!finished || !serving) return { ...outcome, last: null };
  // A failed recreate stopped the release before it (ADR 0038), and putting it back may have been
  // refused: nothing here says it serves again, so the failure is what shows.
  if (latest.state === 'failed' && latest.recreate) return { ...outcome, last: null };
  return {
    ...deploymentStatus(serving.state, serving.stop, serving.maintenance),
    last: serving === latest ? null : outcome.label,
  };
}

/**
 * The label of a deployment. A stop is a deployment too (it removes the replicas instead of
 * starting some): once it succeeded, the application is stopped, not live. So is a maintenance
 * change (ADR 0025): once it entered, the application is in maintenance; once it left, live.
 */
export function deploymentStatus(
  state: Deployment['state'],
  stop = false,
  maintenance: Deployment['maintenance'] = null,
): Status {
  const unfinished =
    state !== 'succeeded' && state !== 'failed' && state !== 'cancelled' && state !== 'rolled_back';
  if (stop && state === 'succeeded') return { label: 'stopped', color: GREY };
  if (stop && unfinished) return { label: 'stopping', color: BLUE };
  if (maintenance === 'enter' && state === 'succeeded')
    return { label: 'in maintenance', color: AMBER };
  if (maintenance === 'enter' && unfinished) return { label: 'entering maintenance', color: BLUE };
  if (maintenance === 'leave' && unfinished) return { label: 'leaving maintenance', color: BLUE };
  switch (state) {
    case 'succeeded':
      return { label: 'live', color: GREEN };
    case 'failed':
      return { label: 'failed', color: RED };
    case 'cancelled':
      return { label: 'cancelled', color: GREY };
    case 'rolled_back':
      return { label: 'rolled back', color: AMBER };
    case 'stopping':
      // Not the application: the release a `recreate` deployment replaces (ADR 0038).
      return { label: 'stopping the previous release', color: BLUE };
    case 'health_checking':
      return { label: 'health check', color: BLUE };
    default:
      return { label: state.replace('_', ' '), color: BLUE };
  }
}

/**
 * What an application's badge says once its latest deployment succeeded: whether its replicas run,
 * from the same list as the "n of m replicas running" line, so the two never disagree (#366).
 */
export function servingStatus(running: number, replicas: number): Status {
  if (running === 0) return { label: 'not running', color: RED };
  if (running < replicas) return { label: 'degraded', color: AMBER };
  return { label: 'live', color: GREEN };
}

export function nodeStatus(status: FleetNode['status']): Status {
  switch (status) {
    case 'ready':
      return { label: 'ready', color: GREEN };
    case 'suspect':
      return { label: 'suspect', color: AMBER };
    case 'down':
      return { label: 'down', color: RED };
    case 'draining':
      return { label: 'draining', color: BLUE };
    case 'enrolling':
      return { label: 'enrolling', color: BLUE };
    default:
      return { label: 'removed', color: GREY };
  }
}

/** "48 s", "1 min 48 s", "1 h 5 min": the length of a deployment or of a backup, or its age so far. */
export function duration(from: string, to: string | null, now = Date.now()): string {
  const seconds = Math.max(0, Math.round(((to ? Date.parse(to) : now) - Date.parse(from)) / 1000));
  if (seconds < 60) return `${String(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  const [large, small, rest] =
    minutes < 60
      ? [`${String(minutes)} min`, 's', seconds % 60]
      : [`${String(Math.floor(minutes / 60))} h`, 'min', minutes % 60];
  return rest ? `${large} ${String(rest)} ${small}` : large;
}

/**
 * What an agent last saw of a replica (ADR 0022): null until it has seen it. A container the agent
 * stopped itself for writing past its disk budget says so.
 */
export function replicaStatus(replica: {
  readonly state: string | null;
  readonly stopReason: string | null;
}): Status | null {
  if (!replica.state) return null;
  if (replica.stopReason === 'disk_limit' && ['exited', 'dead'].includes(replica.state))
    return { label: 'stopped: disk limit', color: RED };
  if (replica.state === 'running') return { label: 'running', color: GREEN };
  return {
    label: replica.state,
    color: ['missing', 'dead', 'exited'].includes(replica.state) ? RED : AMBER,
  };
}

/** Seconds since a moment, for heartbeats. */
export function ageSeconds(at: string | null, now = Date.now()): number | null {
  return at ? Math.max(0, Math.round((now - Date.parse(at)) / 1000)) : null;
}

/** A size an agent reports, for `I18n` to write; null when it is absent or makes no sense. */
export function bytes(value: unknown): { readonly bytes: number } | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? { bytes: value } : null;
}

export function percent(used: number, total: number): number {
  return total > 0 ? Math.min(100, Math.max(0, Math.round((used / total) * 100))) : 0;
}

/** A server's disk, from what its agent reports. */
export interface DiskUse {
  readonly total: number;
  readonly free: number;
  readonly percent: number;
}
/** Null without both values: a free space of 0 is a full disk, an absent one is unknown. */
export function diskUse(facts: Readonly<Record<string, unknown>>): DiskUse | null {
  const { disk_bytes: total, disk_free_bytes: free } = facts;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return null;
  if (typeof free !== 'number' || !Number.isFinite(free) || free < 0 || free > total) return null;
  return { total, free, percent: percent(total - free, total) };
}

/** dd/MM HH:mm, as the design writes times in tables. */
export function shortDate(at: string): string {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${two(date.getDate())}/${two(date.getMonth() + 1)} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function clock(at: string): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
