import { create } from '@bufbuild/protobuf';
import { Inject, Injectable } from '@nestjs/common';
import { SYSTEM_ACTOR } from '@shipkeep/domain';
import { RemoveImageSchema } from '@shipkeep/proto-ts';
import { v7 as uuidv7 } from 'uuid';

import { removalDue } from '../domain/node-images';

import { AgentActions } from './agent-actions';
import { NODE_IMAGE_STORE, NODE_STORE, type NodeImageStore, type NodeStore } from './ports';

/** How long a server has to remove an image: past it, the removal is asked for another day. */
const REMOVAL_LIFETIME_MS = 3600_000;

/**
 * The images the organization's servers were asked to pull, and their removal (ADR 0030, #217).
 * Which of them nothing needs is the caller's to know. Every method runs inside the caller's
 * `runTenant`.
 */
@Injectable()
export class NodeImages {
  constructor(
    @Inject(NODE_IMAGE_STORE) private readonly store: NodeImageStore,
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    private readonly actions: AgentActions,
  ) {}

  /** What these servers hold and may be asked to remove now, by server, the longest there first. */
  async held(
    organizationId: string,
    nodeIds: readonly string[],
    now: Date,
  ): Promise<Map<string, string[]>> {
    const held = new Map<string, string[]>();
    if (!nodeIds.length) return held;
    for (const image of await this.store.held(organizationId, nodeIds)) {
      if (!removalDue(image, now)) continue;
      const references = held.get(image.nodeId);
      if (references) references.push(image.reference);
      else held.set(image.nodeId, [image.reference]);
    }
    return held;
  }

  /**
   * Holds the server's queue until the transaction ends: every pull asked of it was recorded before,
   * with what it is for, or is asked after what this transaction asks, and runs after it.
   */
  lock(organizationId: string, nodeId: string): Promise<boolean> {
    return this.nodes.lockForAdmission(organizationId, nodeId);
  }

  /** Asks the server to remove one image. Its agent leaves an image that anything there uses. */
  async remove(
    organizationId: string,
    nodeId: string,
    reference: string,
    now: Date,
  ): Promise<void> {
    const { id } = await this.actions.enqueue(
      {
        organizationId,
        nodeId,
        idempotencyKey: `image:${uuidv7()}`,
        action: {
          case: 'removeImage',
          value: create(RemoveImageSchema, { imageRef: reference }),
        },
        deadline: new Date(now.getTime() + REMOVAL_LIFETIME_MS),
        actor: SYSTEM_ACTOR,
      },
      now,
    );
    await this.store.removalAsked(organizationId, nodeId, reference, id, now);
  }
}
