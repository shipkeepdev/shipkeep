import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { BackupRecordStore, BackupRun } from '../application/ports';

@Injectable()
export class PrismaBackupRecordStore implements BackupRecordStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.database.run(work);
  }

  async started(): Promise<BackupRun> {
    const rows = await this.database.client.$queryRaw<{ run: string; started: Date }[]>`
      SELECT run, started FROM shipkeep_backup_started()`;
    const row = rows.at(0);
    if (!row) throw new Error('the backup run was not recorded');
    return { id: row.run, startedAt: row.started };
  }

  async succeeded(runId: string): Promise<Date | null> {
    const rows = await this.database.client.$queryRaw<{ started_at: Date | null }[]>`
      SELECT shipkeep_backup_succeeded(${runId}::uuid) AS started_at`;
    return rows.at(0)?.started_at ?? null;
  }
}
