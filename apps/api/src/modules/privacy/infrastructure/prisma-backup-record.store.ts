import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { BackupRecordStore } from '../application/ports';

@Injectable()
export class PrismaBackupRecordStore implements BackupRecordStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.database.run(work);
  }

  async started(): Promise<Date> {
    const rows = await this.database.client.$queryRaw<{ started_at: Date }[]>`
      SELECT shipkeep_backup_started() AS started_at`;
    const started = rows.at(0)?.started_at;
    if (!started) throw new Error('the backup run was not recorded');
    return started;
  }

  async succeeded(): Promise<Date | null> {
    const rows = await this.database.client.$queryRaw<{ started_at: Date | null }[]>`
      SELECT shipkeep_backup_succeeded() AS started_at`;
    return rows.at(0)?.started_at ?? null;
  }
}
