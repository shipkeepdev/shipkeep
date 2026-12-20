import { Injectable } from '@angular/core';

import { type EnvironmentRef, type MetricsRange } from '../delivery/delivery-api';
import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type Database = Schema<'DatabaseDto'>;
export type DatabaseMetrics = Schema<'DatabaseMetricsDto'>;
export type NewDatabase = Schema<'CreateDatabaseDto'>;
export type DatabaseAction = 'start' | 'stop' | 'restart';

const DATABASE =
  '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/databases/{databaseId}';

/** Managed databases of an environment (ADR 0038). No route gives a password. */
@Injectable({ providedIn: 'root' })
export class DatabaseApi extends WorkspaceApi {
  async databases(environment: EnvironmentRef): Promise<readonly Database[]> {
    return (
      await this.required(() =>
        this.client.GET(
          '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/databases',
          { params: { path: environment } },
        ),
      )
    ).items;
  }
  database(environment: EnvironmentRef, databaseId: string): Promise<Database> {
    return this.required(() =>
      this.client.GET(DATABASE, { params: { path: { ...environment, databaseId } } }),
    );
  }
  /** Records the database and chooses its server, which creates it after the answer. */
  create(environment: EnvironmentRef, body: NewDatabase): Promise<Database> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/databases',
        { body, params: { path: environment } },
      ),
    );
  }
  /** Asks for an operation: its server does it after the answer. */
  operate(
    environment: EnvironmentRef,
    databaseId: string,
    action: DatabaseAction,
  ): Promise<Database> {
    const params = { params: { path: { ...environment, databaseId } } };
    switch (action) {
      case 'start':
        return this.required(() => this.client.POST(`${DATABASE}/start`, params));
      case 'stop':
        return this.required(() => this.client.POST(`${DATABASE}/stop`, params));
      case 'restart':
        return this.required(() => this.client.POST(`${DATABASE}/restart`, params));
    }
  }
  /** CPU and memory of its container over the period (ADR 0024). */
  databaseMetrics(
    environment: EnvironmentRef,
    databaseId: string,
    range: MetricsRange,
  ): Promise<DatabaseMetrics> {
    return this.required(() =>
      this.client.GET(`${DATABASE}/metrics`, {
        params: { path: { ...environment, databaseId }, query: { range } },
      }),
    );
  }
}
