import { Injectable } from '@nestjs/common';

import type { BackupSchedule as Row } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { BackupScheduleStore } from '../application/ports';
import { type BackupSchedule, storedReason } from '../domain/backup-schedule';

@Injectable()
export class PrismaBackupScheduleStore implements BackupScheduleStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async find(id: string): Promise<BackupSchedule | undefined> {
    const row = await this.database.client.backupSchedule.findUnique({ where: { id } });
    return row ? shown(row) : undefined;
  }

  async lock(id: string): Promise<BackupSchedule | undefined> {
    await this.database.client.$queryRaw`
      SELECT id FROM backup_schedules WHERE id = ${id}::uuid FOR UPDATE`;
    return this.find(id);
  }

  async ofDatabase(databaseId: string): Promise<BackupSchedule | undefined> {
    const row = await this.database.client.backupSchedule.findUnique({ where: { databaseId } });
    return row ? shown(row) : undefined;
  }

  async insert(schedule: BackupSchedule): Promise<void> {
    await this.database.client.backupSchedule.createMany({ data: schedule });
  }

  async change(id: string, change: Parameters<BackupScheduleStore['change']>[1]): Promise<void> {
    await this.database.client.backupSchedule.updateMany({ where: { id }, data: change });
  }

  async remove(id: string): Promise<void> {
    await this.database.client.backupSchedule.deleteMany({ where: { id } });
  }

  count(organizationId: string): Promise<number> {
    return this.database.client.backupSchedule.count({ where: { organizationId } });
  }
}

function shown(row: Row): BackupSchedule {
  return { ...row, skipReason: storedReason(row.skipReason) ?? null };
}
