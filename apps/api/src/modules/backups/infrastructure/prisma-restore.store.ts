import { Injectable } from '@nestjs/common';

import { Prisma, type Restore as Row } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { RestoreChange, RestoreStore } from '../application/ports';
import { leftBehind, type Restore, RESTORE_STATES } from '../domain/restore';

@Injectable()
export class PrismaRestoreStore implements RestoreStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async insert(restore: Restore): Promise<void> {
    await this.database.client.restore.createMany({ data: columns(restore) });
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
    const { client } = this.database;
    const where = { backupId, endedAt: null };
    return (
      (await client.restore.count({ where })) > 0 || (await client.restoreTest.count({ where })) > 0
    );
  }

  async change(id: string, change: RestoreChange, now: Date): Promise<void> {
    await this.database.client.restore.updateMany({
      where: { id },
      data: { ...columns(change), updatedAt: now },
    });
  }
}

/** What Prisma writes as JSON: a null column, not the JSON null. */
function columns<T extends Pick<RestoreChange, 'applications'>>({ applications, ...rest }: T) {
  return {
    ...rest,
    ...(applications === undefined
      ? {}
      : { applications: applications === null ? Prisma.DbNull : (applications as object[]) }),
  };
}

export function storedRestore({ ordinal: _order, ...row }: Row): Restore {
  return {
    ...row,
    applications: leftBehind(row.applications),
    // The column's CHECK holds the same list.
    state: RESTORE_STATES.find((state) => state === row.state) ?? 'failed',
  };
}
