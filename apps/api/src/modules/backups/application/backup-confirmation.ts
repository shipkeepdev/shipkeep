import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { BACKUP_STORE, type BackupStore } from './ports';

/** `backup.delete` confirms against the name of the database it copies, deleted or not. */
@Injectable()
export class BackupConfirmation implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('backup.delete', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve({ target }: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    const backup = isTenantId(target) ? await this.store.byId(target) : undefined;
    if (!backup || backup.deletedAt) return null;
    const { databaseName: name, projectId, environmentId } = backup;
    return { name, environment: { projectId, environmentId } };
  }
}
