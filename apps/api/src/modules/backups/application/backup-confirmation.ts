import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { type BackupSubject, copiedName } from '../domain/backup';

import { BACKUP_STORE, type BackupStore } from './ports';

/** What confirms the removal of a backup: each has the permission that deletes what it copies. */
export const REMOVAL = {
  database: 'backup.delete',
  volume: 'volume_backup.delete',
} as const satisfies Record<BackupSubject['subject'], string>;

/**
 * `backup.delete` confirms against the name of the database it copies, deleted or not, and
 * `volume_backup.delete` against that of the volume.
 */
@Injectable()
export class BackupConfirmation implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('backup.delete', this);
    this.targets.register('volume_backup.delete', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve({ action, target }: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    const backup = isTenantId(target) ? await this.store.byId(target) : undefined;
    if (!backup || backup.deletedAt || action !== REMOVAL[backup.subject]) return null;
    const { projectId, environmentId } = backup;
    return { name: copiedName(backup), environment: { projectId, environmentId } };
  }
}
