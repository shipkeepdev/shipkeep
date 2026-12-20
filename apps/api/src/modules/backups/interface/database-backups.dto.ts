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
import type { BackupStanding } from '../domain/backups-row';
import { nextTestDue, RESTORE_TEST_LEVELS, restoreTestLevel } from '../domain/restore-test';

import { RestoreTestDto, restoreTestDto } from './restore-test.dto';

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
/** Once a week, a good backup of the schedule goes into a scratch database, which is thrown away. */
export class RestoreTestsDto {
  @ApiProperty({ description: 'Set with the schedule.' }) enabled!: boolean;
  @ApiProperty({
    enum: RESTORE_TEST_LEVELS,
    description:
      'off. pending: none has passed lately, and none is late. current: one passed. late: two were due since the last one that passed, or since they were enabled, so nothing is proved any more. failed: the last one that ran to its end failed. late and failed are for someone to look at.',
  })
  level!: string;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the last one that passed ended, whatever came since.',
  })
  lastPassedAt!: string | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When the backup that is tested next is due: the test starts once it has succeeded. Null while they are off.',
  })
  nextAt!: string | null;
  @ApiProperty({
    type: RestoreTestDto,
    nullable: true,
    description: 'The last one, whatever it came to. Null when none was ever due.',
  })
  last!: RestoreTestDto | null;
}
export class BackupStandingDto {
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
export class DatabaseBackupsDto extends BackupStandingDto {
  @ApiProperty({ type: RestoreTestsDto }) restoreTests!: RestoreTestsDto;
}

/** What a database or a volume shows of its backups (ADR 0038, section 6), its times worked out. */
export function backupStandingDto(
  { lastSucceededAt, underway, schedule }: BackupStanding,
  now = new Date(),
): BackupStandingDto {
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

/** The same of a database, with its restore tests: the files of a volume have none. */
export function databaseBackupsDto(backups: DatabaseBackups, now = new Date()): DatabaseBackupsDto {
  const { schedule, tests } = backups;
  return Object.assign(backupStandingDto(backups, now), {
    restoreTests: {
      enabled: Boolean(schedule?.restoreTestsSince),
      level: restoreTestLevel(schedule, tests, now),
      lastPassedAt: tests.lastPassedAt?.toISOString() ?? null,
      nextAt: (schedule && nextTestDue(schedule, tests.last, now)?.toISOString()) ?? null,
      last: tests.last && restoreTestDto(tests.last),
    },
  });
}
