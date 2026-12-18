import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ConfirmationRecord, ConfirmationStore } from '../application/ports';
import { type ConfirmationRequest, isAccountAction } from '../domain/confirmation-token';

/** The row's organization: none for an action on the account itself. */
function organizationOf(request: Pick<ConfirmationRequest, 'organizationId' | 'action'>) {
  return isAccountAction(request.action) ? null : request.organizationId;
}

@Injectable()
export class PrismaConfirmationStore implements ConfirmationStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async insert(record: ConfirmationRecord): Promise<void> {
    await this.database.client.confirmationToken.createMany({
      data: { ...record, organizationId: organizationOf(record) },
    });
  }

  async consume(
    id: string,
    request: ConfirmationRequest,
    userId: string,
    now: Date,
  ): Promise<boolean> {
    // One conditional update: concurrent consumers cannot both succeed.
    const result = await this.database.client.confirmationToken.updateMany({
      where: {
        id,
        organizationId: organizationOf(request),
        action: request.action,
        target: request.target,
        userId,
        usedAt: null,
        expiresAt: { gt: now },
      },
      data: { usedAt: now },
    });
    return result.count === 1;
  }

  async usable(
    id: string,
    request: ConfirmationRequest,
    userId: string,
    now: Date,
  ): Promise<boolean> {
    const found = await this.database.client.confirmationToken.count({
      where: {
        id,
        organizationId: organizationOf(request),
        action: request.action,
        target: request.target,
        userId,
        usedAt: null,
        expiresAt: { gt: now },
      },
    });
    return found === 1;
  }
}
