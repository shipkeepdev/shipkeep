import { Injectable } from '@angular/core';

import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type BackupTarget = Schema<'BackupTargetDto'>;
export type BackupTargetCreated = Schema<'BackupTargetCreatedDto'>;
export type NewBackupTarget = Schema<'CreateBackupTargetDto'>;
export type BackupTargetSettings = Schema<'UpdateBackupTargetDto'>;

/** The S3 storages an organization's backups go to (ADR 0038). No secret is ever read back. */
@Injectable({ providedIn: 'root' })
export class BackupTargetsApi extends WorkspaceApi {
  async targets(organizationId: string): Promise<readonly BackupTarget[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/backup-targets', {
          params: { path: { organizationId } },
        }),
      )
    ).items;
  }
  /** Tests and stores one. The answer holds its recovery key, for the only time. */
  create(organizationId: string, body: NewBackupTarget): Promise<BackupTargetCreated> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/backup-targets', {
        body,
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  update(
    organizationId: string,
    targetId: string,
    body: BackupTargetSettings,
  ): Promise<BackupTarget> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/backup-targets/{targetId}/settings',
        { body, params: { path: { organizationId, targetId }, header: this.browser() } },
      ),
    );
  }
  makeDefault(organizationId: string, targetId: string): Promise<BackupTarget> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/backup-targets/{targetId}/default', {
        params: { path: { organizationId, targetId }, header: this.browser() },
      }),
    );
  }
  /** Removes one, once the name typed gave a single-use confirmation (SPEC 3.6). */
  async remove(organizationId: string, targetId: string, name: string): Promise<void> {
    const { token } = await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
        body: { action: 'backup_target.delete', target: targetId, name },
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
    await this.execute(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/backup-targets/{targetId}/remove', {
        body: { confirmation: token },
        params: { path: { organizationId, targetId }, header: this.browser() },
      }),
    );
  }
  /** Values the browser request filter replaces; required by the generated types. */
  private browser(): { Origin: string; 'X-Shipkeep-CSRF': string } {
    return { Origin: this.origin, 'X-Shipkeep-CSRF': '' };
  }
}
