import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { BACKUP_TARGET_STORE, type BackupTargetStore } from './ports';

/** `backup_target.delete` confirms against the target's name (SPEC 3.6, ADR 0038). */
@Injectable()
export class BackupTargetConfirmation implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(BACKUP_TARGET_STORE) private readonly store: BackupTargetStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('backup_target.delete', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    if (!isTenantId(request.target)) return null;
    const target = await this.store.find(request.organizationId, request.target);
    return target ? { name: target.name } : null;
  }
}
