import { ApiProperty } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

import {
  BACKUP_RETENTIONS,
  type BackupRetention,
  type BackupTarget,
} from '../domain/backup-target';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const RETENTION =
  'Who removes old backups: `shipkeep`, or `bucket` when its own rules do. With `bucket`, credentials that cannot delete are accepted.';

export class BackupOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
}
export class BackupTargetPathDto extends BackupOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) targetId!: string;
}

export class CreateBackupTargetDto {
  @ApiProperty({ minLength: 1, maxLength: 64, example: 'backups-par' })
  @IsString()
  @Length(1, 64)
  name!: string;
  @ApiProperty({
    maxLength: 512,
    example: 'https://s3.fr-par.scw.cloud',
    description: 'HTTPS address of the storage, without the bucket and without credentials.',
  })
  @IsString()
  @Length(1, 512)
  endpoint!: string;
  @ApiProperty({ maxLength: 32, example: 'fr-par' })
  @IsString()
  @Length(1, 32)
  region!: string;
  @ApiProperty({ minLength: 3, maxLength: 63, example: 'acme-backups' })
  @IsString()
  @Length(1, 63)
  bucket!: string;
  @ApiProperty({
    required: false,
    maxLength: 255,
    default: '',
    example: 'shipkeep/',
    description: 'Folder of the bucket the backups go to; empty for its root.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  prefix?: string;
  @ApiProperty({
    required: false,
    default: true,
    description: 'The bucket in the path of a request (`true`), or in its host name.',
  })
  @IsOptional()
  @IsBoolean()
  pathStyle?: boolean;
  @ApiProperty({
    required: false,
    enum: BACKUP_RETENTIONS,
    default: 'shipkeep',
    description: RETENTION,
  })
  @IsOptional()
  @IsIn(BACKUP_RETENTIONS)
  retention?: BackupRetention;
  @ApiProperty({ minLength: 1, maxLength: 128 })
  @IsString()
  @Length(1, 128)
  accessKeyId!: string;
  @ApiProperty({
    minLength: 1,
    maxLength: 512,
    writeOnly: true,
    description: 'Secret access key. Never returned.',
  })
  @IsString()
  @Length(1, 512)
  secretAccessKey!: string;
}

export class UpdateBackupTargetDto {
  @ApiProperty({ minLength: 1, maxLength: 64 })
  @IsString()
  @Length(1, 64)
  name!: string;
  @ApiProperty({ enum: BACKUP_RETENTIONS, description: RETENTION })
  @IsIn(BACKUP_RETENTIONS)
  retention!: BackupRetention;
  @ApiProperty({
    required: false,
    minLength: 1,
    maxLength: 128,
    description: 'With `secretAccessKey`, replaces the credentials. Left out, they stay.',
  })
  @IsOptional()
  @IsString()
  @Length(1, 128)
  accessKeyId?: string;
  @ApiProperty({
    required: false,
    minLength: 1,
    maxLength: 512,
    writeOnly: true,
    description: 'Secret access key. Never returned.',
  })
  @IsOptional()
  @IsString()
  @Length(1, 512)
  secretAccessKey?: string;
}

export class RemoveBackupTargetDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'A confirmation token for `backup_target.delete` (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}

export class BackupTargetDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ example: 'https://s3.fr-par.scw.cloud' }) endpoint!: string;
  @ApiProperty() region!: string;
  @ApiProperty() bucket!: string;
  @ApiProperty({ description: 'Empty, or a folder path that ends with `/`.' }) prefix!: string;
  @ApiProperty() pathStyle!: boolean;
  @ApiProperty({ enum: BACKUP_RETENTIONS, description: RETENTION }) retention!: BackupRetention;
  @ApiProperty({ description: 'The target an environment uses unless it names another.' })
  isDefault!: boolean;
  @ApiProperty({ description: 'Last characters of the access key id; empty for a short one.' })
  accessKeyHint!: string;
  @ApiProperty({ type: 'integer', description: 'Incremented each time they are replaced.' })
  credentialsVersion!: number;
  @ApiProperty({
    example: 'age1pq1…',
    description:
      'The age public key the backups of this target are encrypted to: hybrid post-quantum, 1959 characters.',
  })
  publicKey!: string;
  @ApiProperty({ format: 'date-time', description: 'When the credentials last passed the test.' })
  testedAt!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class BackupTargetsListDto {
  @ApiProperty({ type: [BackupTargetDto] }) items!: BackupTargetDto[];
}
export class BackupTargetCreatedDto {
  @ApiProperty({ type: BackupTargetDto }) target!: BackupTargetDto;
  @ApiProperty({
    example: 'AGE-SECRET-KEY-PQ-1…',
    description:
      'The recovery key: the age identity that reads every backup of this target, with age 1.3 or later. Shown once, by this answer alone.',
  })
  recoveryKey!: string;
}

export function backupTargetDto(target: BackupTarget): BackupTargetDto {
  return {
    id: target.id,
    name: target.name,
    endpoint: target.endpoint,
    region: target.region,
    bucket: target.bucket,
    prefix: target.prefix,
    pathStyle: target.pathStyle,
    retention: target.retention,
    isDefault: target.isDefault,
    accessKeyHint: target.accessKeyHint,
    credentialsVersion: target.version,
    publicKey: target.recipient,
    testedAt: target.testedAt.toISOString(),
    createdAt: target.createdAt.toISOString(),
    updatedAt: target.updatedAt.toISOString(),
  };
}
