import { Injectable } from '@angular/core';

import { type EnvironmentRef } from '../delivery/delivery-api';
import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type EnvironmentMap = Schema<'EnvironmentMapDto'>;
export type MapApplication = Schema<'MapApplicationDto'>;
export type MapDatabase = Schema<'MapDatabaseDto'>;
export type MapServer = Schema<'MapServerDto'>;
export type ServerLoss = Schema<'ServerLossDto'>;
export type ApplicationLoss = Schema<'ApplicationWithoutServerDto'>;

const MAP =
  '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/map';

/** What an environment holds and how it is linked, and what would stop with a server (ADR 0045). */
@Injectable({ providedIn: 'root' })
export class MapApi extends WorkspaceApi {
  map(environment: EnvironmentRef): Promise<EnvironmentMap> {
    return this.required(() => this.client.GET(MAP, { params: { path: { ...environment } } }));
  }
  /** Nothing is stopped: the control plane works out what would be. */
  without(environment: EnvironmentRef, nodeId: string): Promise<ServerLoss> {
    return this.required(() =>
      this.client.GET(`${MAP}/without/{nodeId}`, {
        params: { path: { ...environment, nodeId } },
      }),
    );
  }
}
