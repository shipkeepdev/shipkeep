import { Injectable } from '@nestjs/common';

import type { Restore as Row } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { RestoreChange, RestoreStore } from '../application/ports';
import { type Restore, RESTORE_STATES } from '../domain/restore';

@Injectable()
export class PrismaRestoreStore implements RestoreStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async insert(restore: Restore): Promise<void> {
    await this.database.client.restore.createMany({ data: restore });
  }

  async byAction(actionId: string): Promise<Restore | undefined> {
    const row = await this.database.client.restore.findFirst({
      where: { actionId, state: 'restoring' },
    });
    return row ? storedRestore(row) : undefined;
  }

  async byId(id: string): Promise<Restore | undefined> {
    const row = await this.database.client.restore.findUnique({ where: { id } });
    return row ? storedRestore(row) : undefined;
  }

  async ofDeployment(deploymentId: string): Promise<Restore[]> {
    const rows = await this.database.client.restore.findMany({
      where: { deploymentId },
      orderBy: { ordinal: 'asc' },
    });
    return rows.map(storedRestore);
  }

  async ofApplication(applicationId: string, limit: number): Promise<Restore[]> {
    const rows = await this.database.client.restore.findMany({
      where: { applicationId },
      orderBy: { ordinal: 'desc' },
      take: limit,
    });
    return rows.map(storedRestore);
  }

  async reads(backupId: string): Promise<boolean> {
    return (await this.database.client.restore.count({ where: { backupId, endedAt: null } })) > 0;
  }

  async change(id: string, change: RestoreChange, now: Date): Promise<void> {
    await this.database.client.restore.updateMany({
      where: { id },
      data: { ...change, updatedAt: now },
    });
  }
}

export function storedRestore({ ordinal: _order, ...row }: Row): Restore {
  return {
    ...row,
    // The column's CHECK holds the same list.
    state: RESTORE_STATES.find((state) => state === row.state) ?? 'failed',
  };
}
