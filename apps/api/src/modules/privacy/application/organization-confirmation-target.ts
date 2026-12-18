import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { ORGANIZATION_DELETION_STORE, type OrganizationDeletionStore } from './ports';

/**
 * `organization.delete` confirms against the organization's slug (ADR 0037, section 8). The target
 * is the organization itself; one being deleted already confirms nothing.
 */
@Injectable()
export class OrganizationConfirmationTarget implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(ORGANIZATION_DELETION_STORE) private readonly store: OrganizationDeletionStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('organization.delete', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    if (request.target !== request.organizationId) return null;
    const state = await this.store.state(request.organizationId);
    return state && !state.purgeAt ? { name: state.slug } : null;
  }
}
