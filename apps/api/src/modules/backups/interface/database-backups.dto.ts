import { ApiProperty } from '@nestjs/swagger';

import type { DatabaseBackups } from '../../data/application/ports';
import {
  BACKUP_LEVELS,
  backupLevel,
  nextDue,
  SKIP_REASONS,
  skipText,
} from '../domain/backup-schedule';
import { BACKUP_RETENTIONS } from '../domain/backup-target';

export class BackupSkippedDto {
  @ApiProperty({ format: 'date-time' }) at!: string;
  @ApiProperty({ enum: SKIP_REASONS }) reason!: string;
  @ApiProperty({ description: 'The reason in words.' }) message!: string;
}
export class BackupScheduleDto {
  @ApiProperty({
    description: 'Five fields, in UTC: minute, hour, day of the month, month, day of the week.',
  })
  cron!: string;
  @ApiProperty({
    type: 'integer',
    description: 'Successful backups of the schedule that are kept, when Shipkeep removes them.',
  })
  keep!: number;
  @ApiProperty({
    enum: BACKUP_RETENTIONS,
    nullable: true,
    type: String,
    description:
      'Who removes old backups, from the default target: with bucket, keep removes nothing. Null without a target.',
  })
  retention!: string | null;
  @ApiProperty({ format: 'date-time' }) nextRunAt!: string;
  @ApiProperty({
    type: BackupSkippedDto,
    nullable: true,
    description: 'Why the last due time made no backup. Null once one does.',
  })
  skipped!: BackupSkippedDto | null;
}
export class DatabaseBackupsDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When its last backup that succeeded ended, whatever failed since. Null: never backed up.',
  })
  lastSucceededAt!: string | null;
  @ApiProperty({
    description:
      'Its server may be copying it: a database is then neither stopped nor changed, and a volume is not deleted.',
  })
  underway!: boolean;
  @ApiProperty({
    enum: BACKUP_LEVELS,
    description:
      'never: no good backup yet. current. late: two due times passed since the last good one, or since the schedule was set. unscheduled: a good backup, and no schedule.',
  })
  level!: string;
  @ApiProperty({ type: BackupScheduleDto, nullable: true }) schedule!: BackupScheduleDto | null;
}

/** What a database or a volume shows of its backups (ADR 0038, section 6), its times worked out. */
export function databaseBackupsDto(
  { lastSucceededAt, underway, schedule }: DatabaseBackups,
  now = new Date(),
): DatabaseBackupsDto {
  return {
    lastSucceededAt: lastSucceededAt?.toISOString() ?? null,
    underway,
    level: backupLevel(lastSucceededAt, schedule, now),
    schedule: schedule && {
      cron: schedule.cron,
      keep: schedule.keep,
      retention: schedule.retention,
      nextRunAt: nextDue(schedule.cron, now).toISOString(),
      skipped:
        schedule.skippedAt && schedule.skipReason
          ? {
              at: schedule.skippedAt.toISOString(),
              reason: schedule.skipReason,
              message: skipText(schedule.skipReason),
            }
          : null,
    },
  };
}
