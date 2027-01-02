import type { ServingDeployment } from '../../apps/domain/application';
import type { ObservedState } from '../../deployments/domain/observations';
import type { NodeStatus } from '../../fleet/domain/node';

export const APPLICATION_STATES = [
  'not_deployed',
  'stopped',
  'maintenance',
  'running',
  'degraded',
  'down',
  'unknown',
] as const;
export type ApplicationState = (typeof APPLICATION_STATES)[number];

/** A replica of the release that serves, with what is known of it and of its server. */
export interface MapReplica {
  /** What its server last said of it; null before it looked. */
  readonly state: ObservedState | null;
  readonly server: NodeStatus;
}

/** Servers whose last words say nothing of now. */
const SILENT: readonly NodeStatus[] = ['down', 'removed'];

/** Whether a replica is known to run: what a server said before it went silent does not count. */
export function runs({ state, server }: MapReplica): boolean {
  return state === 'running' && !SILENT.includes(server);
}

/**
 * What an application does now, from what was last asked (`serving`, its last deployment that
 * succeeded) and from the replicas themselves, `asked` of them being wanted. A success says what was
 * true at its end, and nothing of a container that stopped since.
 */
export function applicationState(
  serving: ServingDeployment | null,
  asked: number,
  replicas: readonly MapReplica[],
): ApplicationState {
  if (!serving) return 'not_deployed';
  if (serving.stop) return 'stopped';
  if (serving.maintenance === 'enter') return 'maintenance';
  const running = replicas.filter(runs).length;
  const unseen = replicas.filter(
    ({ state, server }) => state === null && !SILENT.includes(server),
  ).length;
  if (running === 0) return unseen > 0 ? 'unknown' : 'down';
  return running + unseen < asked ? 'degraded' : 'running';
}
