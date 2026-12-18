import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { ACCOUNT_DELETION_STORE, type AccountDeletionStore } from './ports';

/**
 * `account.delete` confirms against the account's address (ADR 0037, section 8). The target is
 * the requester's own account: the command has checked that before it resolves.
 */
@Injectable()
export class AccountConfirmationTarget implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(ACCOUNT_DELETION_STORE) private readonly store: AccountDeletionStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('account.delete', this);
  }

  /** Called inside the requester's account scope. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    if (!isTenantId(request.target) || request.target !== request.organizationId) return null;
    const email = await this.store.activeEmail(request.target);
    return email ? { name: email } : null;
  }
}
