import { Injectable, type OnModuleInit } from '@nestjs/common';
import { fromPrisma } from 'pg-boss';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { BackupScheduler } from '../application/ports';

export const BACKUP_SCHEDULE_QUEUE = 'backup-schedule';

/**
 * The due times of schedules (ADR 0038, section 6), kept by pg-boss in the database: one of its own
 * schedules for each, set and removed with the row it is for. It sends one job at each due time, in
 * UTC, and a single one for all those that passed while no control plane ran.
 */
@Injectable()
export class BackupScheduleQueue implements BackupScheduler, OnModuleInit {
  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(BACKUP_SCHEDULE_QUEUE, {
      policy: 'stately',
      retryLimit: 20,
      retryDelay: 15,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 120,
      retentionSeconds: 7 * 86400,
      deleteAfterSeconds: 86400,
    });
  }

  async start({
    id,
    organizationId,
    cron,
  }: Parameters<BackupScheduler['start']>[0]): Promise<void> {
    await this.jobs.schedule(
      BACKUP_SCHEDULE_QUEUE,
      cron,
      { organizationId, scheduleId: id },
      { key: id, tz: 'UTC', missed: 'once', singletonKey: id, ...this.transaction() },
    );
  }

  async stop(id: string): Promise<void> {
    await this.jobs.unschedule(BACKUP_SCHEDULE_QUEUE, id, this.transaction());
  }

  /** The same due time again, in a minute. */
  async again(organizationId: string, scheduleId: string, waited: number): Promise<void> {
    await this.jobs.send(
      BACKUP_SCHEDULE_QUEUE,
      { organizationId, scheduleId, waited },
      { singletonKey: scheduleId, startAfter: 60 },
    );
  }

  private transaction() {
    return this.database.inTransaction() ? { db: fromPrisma(this.database.client) } : {};
  }
}
