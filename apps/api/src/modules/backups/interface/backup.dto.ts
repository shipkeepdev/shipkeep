import { ApiProperty } from '@nestjs/swagger';
import { Length, Matches } from 'class-validator';

import { ENGINES } from '../../data/domain/engine-catalogue';
import { DatabasePathDto } from '../../data/interface/database.dto';
import { type Backup, BACKUP_FAILURES, BACKUP_STATES, failureText } from '../domain/backup';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const STATES = [...BACKUP_STATES.slice(0, 4), 'cancelling', ...BACKUP_STATES.slice(4)];

export class BackupPathDto extends DatabasePathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) backupId!: string;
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
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null once the database was deleted.',
  })
  databaseId!: string | null;
  @ApiProperty() databaseName!: string;
  @ApiProperty({ enum: ENGINES.map(({ id }) => id) }) engine!: string;
  @ApiProperty() major!: string;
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
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) endedAt!: string | null;
}
export class BackupListDto {
  @ApiProperty({ type: [BackupDto], description: 'The last 100, the latest first.' })
  items!: BackupDto[];
}

export function backupDto(backup: Backup): BackupDto {
  const { failure } = backup;
  return {
    id: backup.id,
    databaseId: backup.databaseId,
    databaseName: backup.databaseName,
    engine: backup.engine,
    major: backup.major,
    state: backup.cancelledAt && !backup.endedAt ? 'cancelling' : backup.state,
    attempt: backup.attempt,
    failure: failure && { reason: failure, message: failureText(failure) },
    retryAt: backup.retryAt?.toISOString() ?? null,
    destination: {
      targetId: backup.targetId,
      endpoint: backup.endpoint,
      bucket: backup.bucket,
      objectKey: backup.objectKey,
    },
    sizeBytes: backup.sizeBytes,
    sha256: backup.sha256,
    createdAt: backup.createdAt.toISOString(),
    endedAt: backup.endedAt?.toISOString() ?? null,
  };
}
