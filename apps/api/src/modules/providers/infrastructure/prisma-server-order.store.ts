import { Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { Prisma, type ServerOrder as Row } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ServerOrderStore } from '../application/ports';
import type { ServerOrderRecord, ServerOrderState } from '../domain/server-order';
import type { ServerProviderName } from '../domain/server-provider';

@Injectable()
export class PrismaServerOrderStore implements ServerOrderStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async insert({ monthly, ...order }: ServerOrderRecord): Promise<void> {
    try {
      await this.database.client.serverOrder.create({
        data: { ...order, monthlyNet: monthly.net, monthlyGross: monthly.gross },
      });
    } catch (error: unknown) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictError(
          'server_order_in_progress',
          'Another server is being ordered. Wait until its provider answered.',
        );
      throw error;
    }
  }

  async find(organizationId: string, id: string): Promise<ServerOrderRecord | undefined> {
    const row = await this.database.client.serverOrder.findFirst({ where: { organizationId, id } });
    return row ? record(row) : undefined;
  }

  async list(organizationId: string, limit: number): Promise<ServerOrderRecord[]> {
    const rows = await this.database.client.serverOrder.findMany({
      where: { organizationId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });
    return rows.map(record);
  }

  async end(
    { organizationId, id }: Parameters<ServerOrderStore['end']>[0],
    end: Parameters<ServerOrderStore['end']>[1],
    now: Date,
  ): Promise<void> {
    await this.database.client.serverOrder.updateMany({
      where: { organizationId, id, state: 'sending' },
      data: { ...end, updatedAt: now },
    });
  }
}

// The database constrains the state and the provider.
function record({ monthlyNet, monthlyGross, serverId, ...row }: Row): ServerOrderRecord {
  return {
    ...row,
    provider: row.provider as ServerProviderName,
    state: row.state as ServerOrderState,
    monthly: { net: monthlyNet, gross: monthlyGross },
    // An identifier read from the provider as a safe integer.
    serverId: serverId === null ? null : Number(serverId),
  };
}
