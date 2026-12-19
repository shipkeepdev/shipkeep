import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import { ENGINES } from '../../data/domain/engine-catalogue';
import { DatabaseEnvironmentPathDto, DatabasePathDto } from '../../data/interface/database.dto';
import type { BackupView } from '../application/backup-commands';
import { SCHEDULE_KEEP } from '../domain/backup-schedule';
import { BACKUP_RETENTIONS } from '../domain/backup-target';
import { BACKUP_FAILURES, BACKUP_STATES, BACKUP_SUBJECTS, failureText } from '../domain/backup';

import { RestoreTestDto, restoreTestDto } from './restore-test.dto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const given = (_object: unknown, value: unknown) => value !== undefined;
const STATES = [...BACKUP_STATES.slice(0, 4), 'cancelling', ...BACKUP_STATES.slice(4)];

export class BackupPathDto extends DatabasePathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) backupId!: string;
}

export class EnvironmentBackupPathDto extends DatabaseEnvironmentPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) backupId!: string;
}
export class EnvironmentBackupQueryDto {
  @ApiPropertyOptional({
    enum: ['true'],
    description:
      'Only those that deleted databases left, or deleted volumes with subject=volume. Those of live ones would otherwise push them out of the list.',
  })
  @ValidateIf(given)
  @IsIn(['true'])
  deleted?: 'true';
  @ApiPropertyOptional({
    enum: BACKUP_SUBJECTS,
    description: 'Only those of this kind. Left out: both, or databases with deleted=true.',
  })
  @ValidateIf(given)
  @IsIn(BACKUP_SUBJECTS)
  subject?: (typeof BACKUP_SUBJECTS)[number];
}
export class RemoveBackupDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `backup.delete` on this backup (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}

export class SetBackupScheduleDto {
  @ApiProperty({
    maxLength: 128,
    example: '0 3 * * *',
    description:
      'Five fields, in UTC: minute, hour, day of the month, month, day of the week. At most every 15 minutes, and due within a year.',
  })
  @IsString()
  @MaxLength(128)
  cron!: string;
  @ApiPropertyOptional({
    type: 'integer',
    minimum: SCHEDULE_KEEP.min,
    maximum: SCHEDULE_KEEP.max,
    default: SCHEDULE_KEEP.default,
    description: 'How many of its successful backups are kept, the latest ones.',
  })
  @IsOptional()
  @IsInt()
  @Min(SCHEDULE_KEEP.min)
  @Max(SCHEDULE_KEEP.max)
  keep?: number;
  @ApiPropertyOptional({
    description:
      'Restores one of its good backups into a scratch database every week, on the same server, to see that it comes back. It reads the whole archive from the bucket, which some storages charge for. Left out, it stays as it is: off for a new schedule.',
  })
  @IsOptional()
  @IsBoolean()
  restoreTests?: boolean;
}

export class BackupFailureDto {
  @ApiProperty({ enum: BACKUP_FAILURES }) reason!: string;
  @ApiProperty({ description: 'The reason in words.' }) message!: string;
}
export class BackupDestinationDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The backup target, null once it was removed.',
  })
  targetId!: string | null;
  @ApiProperty({
    enum: BACKUP_RETENTIONS,
    nullable: true,
    type: String,
    description:
      'Who removes the archive. With bucket, and null once the target is gone, removing the backup removes its entry alone: the archive stays in the bucket.',
  })
  retention!: string | null;
  @ApiProperty() endpoint!: string;
  @ApiProperty() bucket!: string;
  @ApiProperty({
    description: 'The name of the archive in the bucket. Each attempt has another one.',
  })
  objectKey!: string;
}
export class BackupDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    enum: BACKUP_SUBJECTS,
    description:
      'What it copied. The fields of the other kind are null: databaseName, engine, major, cpuMillis and memoryBytes, or applicationName and volumeName.',
  })
  subject!: string;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null once the database was deleted.',
  })
  databaseId!: string | null;
  @ApiProperty({ type: String, nullable: true }) databaseName!: string | null;
  @ApiProperty({ enum: ENGINES.map(({ id }) => id), type: String, nullable: true })
  engine!: string | null;
  @ApiProperty({ type: String, nullable: true }) major!: string | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null once the application was deleted.',
  })
  applicationId!: string | null;
  @ApiProperty({ type: String, nullable: true }) applicationName!: string | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null once the volume was deleted.',
  })
  volumeId!: string | null;
  @ApiProperty({ type: String, nullable: true }) volumeName!: string | null;
  @ApiProperty({
    description: 'The application was paused while its volume was read: the files stood still.',
  })
  pause!: boolean;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description:
      'What the database had when it was backed up, with memoryBytes and diskBytes: a restore into a new one gives it as much by default.',
  })
  cpuMillis!: number | null;
  @ApiProperty({ type: 'integer', format: 'int64', nullable: true }) memoryBytes!: number | null;
  @ApiProperty({ type: 'integer', format: 'int64' }) diskBytes!: number;
  @ApiProperty({ description: 'Asked for by a schedule, rather than by a person.' })
  scheduled!: boolean;
  @ApiProperty({
    enum: STATES,
    description:
      'starting, copying and completing are under way. waiting: the last attempt failed, and the next one starts at retryAt. cancelling: it was given up, and its server still writes.',
  })
  state!: string;
  @ApiProperty({ type: 'integer', minimum: 1, description: 'From 1 to 4.' }) attempt!: number;
  @ApiProperty({
    type: BackupFailureDto,
    nullable: true,
    description:
      'Why the last attempt that failed did. Null when none failed, and once the backup succeeded; a cancelled one keeps it.',
  })
  failure!: BackupFailureDto | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) retryAt!: string | null;
  @ApiProperty({ type: BackupDestinationDto }) destination!: BackupDestinationDto;
  @ApiProperty({
    type: 'integer',
    format: 'int64',
    nullable: true,
    description: 'Of the archive, encrypted, once its server sent it.',
  })
  sizeBytes!: number | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'SHA-256 of the archive as its server sent it, encrypted.',
  })
  sha256!: string | null;
  @ApiProperty({
    type: RestoreTestDto,
    nullable: true,
    description: 'Its restore test. Null when it had none, as every backup of a volume.',
  })
  restoreTest!: RestoreTestDto | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) endedAt!: string | null;
}
export class BackupListDto {
  @ApiProperty({
    type: [BackupDto],
    description: 'The last 100, the latest first. A removed one is not listed.',
  })
  items!: BackupDto[];
  @ApiProperty({ description: 'True when there are older ones.' }) truncated!: boolean;
}

export function backupDto(backup: BackupView): BackupDto {
  const { failure } = backup;
  return {
    id: backup.id,
    subject: backup.subject,
    databaseId: backup.databaseId,
    databaseName: backup.databaseName,
    engine: backup.engine,
    major: backup.major,
    applicationId: backup.applicationId,
    applicationName: backup.applicationName,
    volumeId: backup.volumeId,
    volumeName: backup.volumeName,
    pause: backup.pause,
    cpuMillis: backup.cpuMillis,
    memoryBytes: backup.memoryBytes,
    diskBytes: backup.diskBytes,
    scheduled: backup.scheduled,
    state: backup.cancelledAt && !backup.endedAt ? 'cancelling' : backup.state,
    attempt: backup.attempt,
    failure: failure && { reason: failure, message: failureText(failure) },
    retryAt: backup.retryAt?.toISOString() ?? null,
    destination: {
      targetId: backup.targetId,
      retention: backup.retention,
      endpoint: backup.endpoint,
      bucket: backup.bucket,
      objectKey: backup.objectKey,
    },
    sizeBytes: backup.sizeBytes,
    sha256: backup.sha256,
    restoreTest: backup.restoreTest && restoreTestDto(backup.restoreTest),
    createdAt: backup.createdAt.toISOString(),
    endedAt: backup.endedAt?.toISOString() ?? null,
  };
}
