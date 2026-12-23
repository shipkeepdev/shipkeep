import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ApiTokenLabel, ApiTokenLabels } from '../application/api-token-labels';

@Injectable()
export class PrismaApiTokenLabels implements ApiTokenLabels {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async of(ids: readonly string[]): Promise<ReadonlyMap<string, ApiTokenLabel>> {
    if (!ids.length) return new Map();
    const rows = await this.database.client.apiToken.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, name: true, userId: true },
    });
    return new Map(rows.map(({ id, name, userId }) => [id, { name, userId }]));
  }
}
