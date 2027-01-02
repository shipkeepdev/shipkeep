import type { ShipkeepConfig } from '@shipkeep/config-schema';
import type { DeploymentState } from '@shipkeep/domain';

import type { ApplicationSource, ServingDeployment } from '../../apps/domain/application';
import type { NodeStatus } from '../../fleet/domain/node';
import type { LinkedApplication } from '../domain/service-links';
import type { MapReplica } from '../domain/application-state';

/** One environment, the unit of a map. */
export interface MapTarget {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

/** A deployment as a list shows it. */
export interface MapDeployment {
  readonly id: string;
  readonly state: DeploymentState;
  readonly stop: boolean;
  readonly maintenance: 'enter' | 'leave' | null;
  readonly recreate: boolean;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
}

/**
 * An application with the configuration of the release that serves, or its current one when none
 * does. Its variables stay here: only the names of those that make a link go further.
 */
export interface StoredMapApplication extends LinkedApplication {
  readonly source: ApplicationSource;
  /** What it is built from; null for an application that runs an image. */
  readonly repository: { readonly fullName: string; readonly branch: string } | null;
  readonly config: ShipkeepConfig;
  /** Null while no deployment of it has succeeded. */
  readonly serving: ServingDeployment | null;
  /** The number of the release that serves. */
  readonly release: number | null;
  /** How many replicas that configuration asks for. */
  readonly asked: number;
  /** Its last deployment, ended or not. */
  readonly deployment: MapDeployment | null;
  /** The replicas placed for the release that serves. */
  readonly replicas: readonly (Pick<MapReplica, 'state'> & { readonly serverId: string })[];
  /** What its servers answer to for it without its configuration listing it (`auto_domain`). */
  readonly automatic: readonly { readonly hostname: string; readonly https: boolean }[];
}

export interface StoredMapServer {
  readonly id: string;
  readonly name: string;
  readonly status: NodeStatus;
  readonly lastHeartbeatAt: Date | null;
}

export interface MapTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}
export const MAP_TRANSACTION = Symbol('MapTransaction');

export const MAP_STORE = Symbol('MapStore');
/** What a map is made of beside the databases. Every method runs inside `runTenant`. */
export interface MapStore {
  /** Those of the environment by name, at most `limit`, each with its replicas as of one moment. */
  applications(target: MapTarget, limit: number): Promise<StoredMapApplication[]>;
  /** Those servers, the removed ones included. */
  servers(organizationId: string, ids: readonly string[]): Promise<StoredMapServer[]>;
}
