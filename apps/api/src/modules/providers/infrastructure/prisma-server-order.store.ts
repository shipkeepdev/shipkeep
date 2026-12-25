import { Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { Prisma, type ServerOrder as Row } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ServerOrderStore } from '../application/ports';
import type {
  ServerDeletionState,
  ServerOrderRecord,
  ServerOrderState,
} from '../domain/server-order';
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

  async list(organizationId: string, limit: number, nodeId?: string): Promise<ServerOrderRecord[]> {
    const rows = await this.database.client.serverOrder.findMany({
      where: { organizationId, ...(nodeId ? { nodeId } : {}) },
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

  async joined(organizationId: string, pairingId: string, nodeId: string): Promise<boolean> {
    const { count } = await this.database.client.serverOrder.updateMany({
      where: { organizationId, pairingId },
      data: { nodeId },
    });
    return count === 1;
  }

  async standing(organizationId: string): Promise<ServerOrderRecord[]> {
    const rows = await this.database.client.serverOrder.findMany({
      where: {
        organizationId,
        state: 'created',
        OR: [{ deletion: null }, { deletion: { not: 'done' satisfies ServerDeletionState } }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return rows.map(record);
  }

  async became(
    { organizationId, id }: Parameters<ServerOrderStore['became']>[0],
    nodeId: string,
  ): Promise<void> {
    await this.database.client.serverOrder.updateMany({
      where: { organizationId, id },
      data: { nodeId },
    });
  }

  async deleting(
    { organizationId, id }: Parameters<ServerOrderStore['deleting']>[0],
    now: Date,
  ): Promise<boolean> {
    const { count } = await this.database.client.serverOrder.updateMany({
      where: {
        organizationId,
        id,
        state: 'created',
        OR: [{ deletion: null }, { deletion: 'refused' }],
      },
      data: { deletion: 'sending', deletionRefusal: null, updatedAt: now },
    });
    return count === 1;
  }

  async deleted(
    { organizationId, id }: Parameters<ServerOrderStore['deleted']>[0],
    refusal: string | null,
    now: Date,
  ): Promise<void> {
    await this.database.client.serverOrder.updateMany({
      where: { organizationId, id, deletion: 'sending' },
      data: {
        deletion: refusal === null ? 'done' : 'refused',
        deletionRefusal: refusal,
        updatedAt: now,
      },
    });
  }
}

// The database constrains the states and the provider.
function record({ monthlyNet, monthlyGross, serverId, ...row }: Row): ServerOrderRecord {
  return {
    ...row,
    provider: row.provider as ServerProviderName,
    state: row.state as ServerOrderState,
    deletion: row.deletion as ServerDeletionState | null,
    monthly: { net: monthlyNet, gross: monthlyGross },
    // An identifier read from the provider as a safe integer.
    serverId: serverId === null ? null : Number(serverId),
  };
}
