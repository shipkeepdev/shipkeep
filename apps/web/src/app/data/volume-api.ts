import { Injectable } from '@angular/core';

import { type EnvironmentRef, type EnvironmentVolume } from '../delivery/delivery-api';
import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

/** A backup of a volume of an application: it has no engine, nor a database's name. */
export type VolumeBackup = Schema<'BackupDto'> & { readonly volumeName: string };
export type VolumeRestore = Schema<'ApplicationRestoreDto'>;
export type VolumesRestoring = Schema<'VolumesRestoringDto'>;

const VOLUME =
  '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/volumes/{volumeId}';
const APPLICATION =
  '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/applications/{applicationId}';

const ofVolume = (backup: Schema<'BackupDto'>): backup is VolumeBackup =>
  backup.subject === 'volume' && backup.volumeName !== null;

/** Backups of the volumes of applications, and their restores (ADR 0038, sections 6 and 7). */
@Injectable({ providedIn: 'root' })
export class VolumeApi extends WorkspaceApi {
  /**
   * The volumes applications mount, in every environment this account may read, those whose backups
   * are late first.
   */
  async ofApplications(
    organizationId: string,
  ): Promise<{ readonly items: readonly EnvironmentVolume[]; readonly truncated: boolean }> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/application-volumes', {
        params: { path: { organizationId } },
      }),
    );
  }
  /** Its last 100 backups, the latest first. */
  async backups(environment: EnvironmentRef, volumeId: string): Promise<readonly VolumeBackup[]> {
    return (
      await this.required(() =>
        this.client.GET(`${VOLUME}/backups`, {
          params: { path: { ...environment, volumeId } },
        }),
      )
    ).items.filter(ofVolume);
  }
  /** Those of the environment's deleted volumes, the last 100. */
  async leftByDeleted(
    environment: EnvironmentRef,
  ): Promise<{ readonly items: readonly VolumeBackup[]; readonly truncated: boolean }> {
    const { items, truncated } = await this.required(() =>
      this.client.GET(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/backups',
        { params: { path: environment, query: { deleted: 'true', subject: 'volume' } } },
      ),
    );
    return { items: items.filter(ofVolume), truncated };
  }
  /**
   * Records a backup: its server makes it after the answer. `pause` freezes the app meanwhile; left
   * out, as its configuration says.
   */
  async backUp(environment: EnvironmentRef, volumeId: string, pause?: boolean): Promise<void> {
    await this.required(() =>
      this.client.POST(`${VOLUME}/backups`, {
        body: pause === undefined ? {} : { pause },
        params: { path: { ...environment, volumeId } },
      }),
    );
  }
  async cancel(environment: EnvironmentRef, volumeId: string, backupId: string): Promise<void> {
    await this.required(() =>
      this.client.POST(`${VOLUME}/backups/{backupId}/cancel`, {
        params: { path: { ...environment, volumeId, backupId } },
      }),
    );
  }
  /** Deletes a backup that has ended, once the control plane accepted its volume's name. */
  async removeBackup(environment: EnvironmentRef, backupId: string, name: string): Promise<void> {
    const { organizationId } = environment;
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'volume_backup.delete', target: backupId, name },
        params: {
          path: { organizationId },
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
        },
      }),
    );
    await this.execute(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/projects/{projectId}/environments/{environmentId}/volume-backups/{backupId}/remove',
        { body: { confirmation: token }, params: { path: { ...environment, backupId } } },
      ),
    );
  }
  /** The last 50 restores into an application, the latest first. */
  async restores(
    environment: EnvironmentRef,
    applicationId: string,
  ): Promise<readonly VolumeRestore[]> {
    return (
      await this.required(() =>
        this.client.GET(`${APPLICATION}/volumes/restores`, {
          params: { path: { ...environment, applicationId } },
        }),
      )
    ).items;
  }
  /**
   * Restores volumes of an application, on their server or on another one, once the control plane
   * accepted its name. A deployment does it, after the answer.
   */
  async restore(
    environment: EnvironmentRef,
    applicationId: string,
    name: string,
    request: Omit<Schema<'RestoreVolumesDto'>, 'confirmation'>,
  ): Promise<VolumesRestoring> {
    const { organizationId } = environment;
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'volume.restore', target: applicationId, name },
        params: {
          path: { organizationId },
          header: { Origin: this.origin, 'X-Shipkeep-CSRF': '' },
        },
      }),
    );
    return this.required(() =>
      this.client.POST(`${APPLICATION}/volumes/restore`, {
        body: { ...request, confirmation: token },
        params: { path: { ...environment, applicationId } },
      }),
    );
  }
}
