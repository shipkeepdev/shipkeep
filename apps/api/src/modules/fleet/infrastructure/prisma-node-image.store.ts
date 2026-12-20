import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { NodeImageStore } from '../application/ports';
import type { HeldImage } from '../domain/node-images';

/** What the images of an organization's nodes are read with, at most: far past any server's. */
const MAX_IMAGES = 50_000;

@Injectable()
export class PrismaNodeImageStore implements NodeImageStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async pulled(
    organizationId: string,
    nodeId: string,
    reference: string,
    now: Date,
  ): Promise<void> {
    await this.database.client.nodeImage.upsert({
      where: { nodeId_reference: { nodeId, reference } },
      create: { organizationId, nodeId, reference, pulledAt: now },
      update: { pulledAt: now, removalActionId: null, removalAskedAt: null },
    });
  }

  async removalAsked(
    organizationId: string,
    nodeId: string,
    reference: string,
    actionId: string,
    now: Date,
  ): Promise<void> {
    await this.database.client.nodeImage.updateMany({
      where: { organizationId, nodeId, reference },
      data: { removalActionId: actionId, removalAskedAt: now },
    });
  }

  async gone(organizationId: string, nodeId: string, actionId: string): Promise<void> {
    await this.database.client.nodeImage.deleteMany({
      where: { organizationId, nodeId, removalActionId: actionId },
    });
  }

  async held(organizationId: string, nodeIds: readonly string[]): Promise<HeldImage[]> {
    return this.database.client.nodeImage.findMany({
      where: { organizationId, nodeId: { in: [...nodeIds] } },
      select: { nodeId: true, reference: true, removalAskedAt: true },
      orderBy: [{ pulledAt: 'asc' }, { reference: 'asc' }],
      take: MAX_IMAGES,
    });
  }
}
