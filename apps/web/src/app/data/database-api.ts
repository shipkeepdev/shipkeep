import { Injectable } from '@angular/core';

import { type EnvironmentRef, type MetricsRange } from '../delivery/delivery-api';
import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

import { type Place } from './database-form';

export type Database = Schema<'DatabaseDto'>;
/** A database with its project and its environment, as a list across them gives it. */
export type PlacedDatabase = Schema<'OrganizationDatabaseDto'>;
export type DatabaseMetrics = Schema<'DatabaseMetricsDto'>;
export type NewDatabase = Schema<'CreateDatabaseDto'>;
/** An engine a database can be created with, as the control plane offers it. */
export type Engine = Schema<'EngineDto'>;
/** A backup of a database, or of a volume of an application: `subject` says which. */
export type AnyBackup = Schema<'BackupDto'>;
/** A backup of a database: one of a volume has no engine, nor a database's name. */
export type Backup = Schema<'BackupDto'> & {
  readonly databaseName: string;
  readonly engine: string;
  readonly major: string;
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
};
export type DatabaseOperation = 'start' | 'stop' | 'restart' | 'update';
/** What a person can ask of a database. */
export type DatabaseAction = DatabaseOperation | 'resize' | 'rotate' | 'delete' | 'backup';
/** What changes of a database's size; what is left out stays. */
export type DatabaseSizeChange = Schema<'ResizeDatabaseDto'>;

const DATABASE =
  '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/databases/{databaseId}';

function ofDatabase(backup: Schema<'BackupDto'>): backup is Backup {
  return backup.subject === 'database';
}

/** Managed databases of an environment (ADR 0038). No route gives a password. */
@Injectable({ providedIn: 'root' })
export class DatabaseApi extends WorkspaceApi {
  /** Every database this account may read in the organization, with where it is (ADR 0038). */
  everyDatabase(organizationId: string): Promise<Schema<'OrganizationDatabaseListDto'>> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/databases', {
        params: { path: { organizationId } },
      }),
    );
  }
  /** The environments a database can go in, by project. */
  async databasePlaces(organizationId: string): Promise<readonly Place[]> {
    return (await this.places(organizationId)).map(({ project, environment }) => ({
      key: `${project.id}/${environment.id}`,
      label: `${project.name} · ${environment.name}`,
    }));
  }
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
  /** The engines offered there, each with its versions, newest first, and its least memory. */
  async engines(environment: EnvironmentRef): Promise<readonly Engine[]> {
    return (
      await this.required(() =>
        this.client.GET(
          '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/database-engines',
          { params: { path: environment } },
        ),
      )
    ).items;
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
    action: DatabaseOperation,
  ): Promise<Database> {
    const params = { params: { path: { ...environment, databaseId } } };
    switch (action) {
      case 'start':
        return this.required(() => this.client.POST(`${DATABASE}/start`, params));
      case 'stop':
        return this.required(() => this.client.POST(`${DATABASE}/stop`, params));
      case 'restart':
        return this.required(() => this.client.POST(`${DATABASE}/restart`, params));
      case 'update':
        return this.required(() => this.client.POST(`${DATABASE}/update`, params));
    }
  }
  /**
   * Gives it another size on its server. Another CPU or memory restarts one that runs; another disk
   * stops nothing.
   */
  resize(
    environment: EnvironmentRef,
    databaseId: string,
    body: DatabaseSizeChange,
  ): Promise<Database> {
    return this.required(() =>
      this.client.POST(`${DATABASE}/resize`, {
        body,
        params: { path: { ...environment, databaseId } },
      }),
    );
  }
  /**
   * Gives it a new password and deploys the apps that use it again. `immediately`, after a leak,
   * has the old one refused first. One that did not finish goes on from there.
   */
  rotatePassword(
    environment: EnvironmentRef,
    databaseId: string,
    immediately: boolean,
  ): Promise<Database> {
    return this.required(() =>
      this.client.POST(`${DATABASE}/rotate-password`, {
        body: { immediately },
        params: { path: { ...environment, databaseId } },
      }),
    );
  }
  /**
   * Deletes it with its data, once the control plane accepted its name. True while its server does
   * it; false when only its records went, its server having been removed.
   */
  async remove(environment: EnvironmentRef, databaseId: string, name: string): Promise<boolean> {
    const { organizationId } = environment;
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'database.delete', target: databaseId, name },
        // Values the browser request filter replaces; required by the generated types.
        params: {
          path: { organizationId },
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
        },
      }),
    );
    const { deletesData } = await this.required(() =>
      this.client.POST(`${DATABASE}/delete`, {
        body: { confirmation: token },
        params: { path: { ...environment, databaseId } },
      }),
    );
    return deletesData;
  }
  /** Its last 100 backups, the latest first (ADR 0038, section 6). */
  async backups(environment: EnvironmentRef, databaseId: string): Promise<readonly Backup[]> {
    return (
      await this.required(() =>
        this.client.GET(`${DATABASE}/backups`, {
          params: { path: { ...environment, databaseId } },
        }),
      )
    ).items.filter(ofDatabase);
  }
  /** Records a backup: its server makes it after the answer. */
  async backUp(environment: EnvironmentRef, databaseId: string): Promise<void> {
    await this.required(() =>
      this.client.POST(`${DATABASE}/backups`, {
        params: { path: { ...environment, databaseId } },
      }),
    );
  }
  /** Those of the environment's deleted databases, the last 100: the live ones do not count. */
  async orphanBackups(
    environment: EnvironmentRef,
  ): Promise<{ readonly items: readonly Backup[]; readonly truncated: boolean }> {
    const { items, truncated } = await this.required(() =>
      this.client.GET(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/backups',
        { params: { path: environment, query: { deleted: 'true' } } },
      ),
    );
    return { items: items.filter(ofDatabase), truncated };
  }
  /** Deletes a backup that has ended, once the control plane accepted its database's name. */
  async removeBackup(environment: EnvironmentRef, backupId: string, name: string): Promise<void> {
    const { organizationId } = environment;
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'backup.delete', target: backupId, name },
        params: {
          path: { organizationId },
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
        },
      }),
    );
    await this.execute(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/backups/{backupId}/remove',
        { body: { confirmation: token }, params: { path: { ...environment, backupId } } },
      ),
    );
  }
  /**
   * Restores it into a new database, as the one backed up unless `body` says otherwise (ADR 0038,
   * section 7). Its server fills it after the answer.
   */
  restore(
    environment: EnvironmentRef,
    backupId: string,
    body: Schema<'RestoreBackupDto'>,
  ): Promise<Database> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/backups/{backupId}/restore',
        { body, params: { path: { ...environment, backupId } } },
      ),
    );
  }
  /**
   * Restores one of its own backups in place of a database, once the control plane accepted its name
   * (ADR 0038, section 7). `leavingBehind` is every application that cannot follow it to `serverId`.
   */
  async restoreInPlace(
    environment: EnvironmentRef,
    databaseId: string,
    backupId: string,
    name: string,
    choice: Omit<Schema<'RestoreInPlaceDto'>, 'confirmation'>,
  ): Promise<Database> {
    const { organizationId } = environment;
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'database.restore', target: databaseId, name },
        params: {
          path: { organizationId },
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
        },
      }),
    );
    return this.required(() =>
      this.client.POST(`${DATABASE}/backups/{backupId}/restore`, {
        body: { confirmation: token, ...choice },
        params: { path: { ...environment, databaseId, backupId } },
      }),
    );
  }
  async cancelBackup(
    environment: EnvironmentRef,
    databaseId: string,
    backupId: string,
  ): Promise<void> {
    await this.required(() =>
      this.client.POST(`${DATABASE}/backups/{backupId}/cancel`, {
        params: { path: { ...environment, databaseId, backupId } },
      }),
    );
  }
  /** Sets when it is backed up, in UTC, and how many of those backups are kept. */
  async setBackupSchedule(
    environment: EnvironmentRef,
    databaseId: string,
    body: Schema<'SetBackupScheduleDto'>,
  ): Promise<void> {
    await this.execute(() =>
      this.client.POST(`${DATABASE}/backup-schedule`, {
        body,
        params: { path: { ...environment, databaseId } },
      }),
    );
  }
  async removeBackupSchedule(environment: EnvironmentRef, databaseId: string): Promise<void> {
    await this.execute(() =>
      this.client.POST(`${DATABASE}/backup-schedule/remove`, {
        params: { path: { ...environment, databaseId } },
      }),
    );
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
