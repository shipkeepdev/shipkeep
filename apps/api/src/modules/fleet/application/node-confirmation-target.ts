import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { isTenantId } from '@shipkeep/domain';

import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';

import { runsControlPlane } from '../domain/control-plane-upgrade';

import { NODE_STORE, type NodeStore } from './ports';

/**
 * `node.remove` confirms against the node's current name (M2.5a2, M2.7b). So does
 * `control_plane.upgrade` (ADR 0028, section 3), which no node but the control plane's has.
 */
@Injectable()
export class NodeConfirmationTarget implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    private readonly targets: ConfirmationTargets,
  ) {}

  onModuleInit(): void {
    this.targets.register('node.remove', this);
    this.targets.register('control_plane.upgrade', this);
  }

  /** Called inside the requester's tenant transaction. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    if (!isTenantId(request.target)) return null;
    const node = await this.nodes.findById(request.organizationId, request.target);
    if (!node || node.status === 'removed') return null;
    if (request.action === 'control_plane.upgrade' && !runsControlPlane(node.facts)) return null;
    return { name: node.name };
  }
}
