import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsString, Length, Matches, ValidateIf } from 'class-validator';

import { BackupStandingDto, backupStandingDto } from '../../backups/interface/database-backups.dto';
import { EnvironmentPathDto } from '../../organizations/interface/resource.dto';
import { type OwnedVolume, VOLUME_RESTORES } from '../domain/volumes';

import { VolumeDto, volumeDto } from './deployment.dto';
import { NamedRefDto } from './node-replica.dto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const given = (_object: unknown, value: unknown) => value !== undefined;

export class OrganizationVolumeQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only those this server stores.' })
  @ValidateIf(given)
  @Length(36, 36)
  @Matches(UUID)
  nodeId?: string;
  @ApiPropertyOptional({
    enum: ['high'],
    description:
      'Only those to warn about: from 80 % of their size or past it, mounted, on a server that was not removed.',
  })
  @ValidateIf(given)
  @IsIn(['high'])
  usage?: 'high';
}

export class VolumePathDto extends EnvironmentPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) volumeId!: string;
}
export class RemoveVolumeDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `volume.remove` on this volume (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}
export class VolumeRemovalAskedDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The agent action that removes the data; null when its server was removed: only the ' +
      'record is gone, and the data stays on its disk.',
  })
  actionId!: string | null;
}

export class VolumeRestoreDto {
  @ApiProperty({
    enum: VOLUME_RESTORES,
    description:
      'fills: a restore writes to it now. failed: one that failed left it. replaced: it holds what was there before the restored data.',
  })
  what!: string;
  @ApiProperty({ format: 'uuid' }) backupId!: string;
  @ApiProperty({
    format: 'date-time',
    description: 'When the restore ended, or was asked while it runs.',
  })
  at!: string;
}

export class OrganizationVolumeDto extends VolumeDto {
  @ApiProperty({
    type: NamedRefDto,
    nullable: true,
    description: 'The application that uses it; null for a database, or once it is deleted.',
  })
  application!: NamedRefDto | null;
  @ApiProperty({
    type: NamedRefDto,
    nullable: true,
    description:
      'The managed database that uses it; null for an application, or once it is deleted.',
  })
  database!: NamedRefDto | null;
  @ApiProperty({ type: NamedRefDto }) project!: NamedRefDto;
  @ApiProperty({ type: NamedRefDto }) environment!: NamedRefDto;
  @ApiProperty({
    type: BackupStandingDto,
    nullable: true,
    description:
      'Its backups, and the schedule that volumes[].backup gives it. Null for the volume of a managed database, which shows its own.',
  })
  backup!: BackupStandingDto | null;
  @ApiProperty({
    type: VolumeRestoreDto,
    nullable: true,
    description: 'Why a detached volume is there, when a restore left it; null for any other.',
  })
  restore!: VolumeRestoreDto | null;
}
export class OrganizationVolumeListDto {
  @ApiProperty({
    type: [OrganizationVolumeDto],
    description: 'The fullest first, at most 200, or 1,000 of one server.',
  })
  items!: OrganizationVolumeDto[];
  @ApiProperty({ description: 'True when there are more than listed.' }) truncated!: boolean;
}
export class ApplicationVolumeListDto {
  @ApiProperty({
    type: [OrganizationVolumeDto],
    description: 'Those this account may read, the ones whose backups are late first, at most 200.',
  })
  items!: OrganizationVolumeDto[];
  @ApiProperty({ description: 'True when there are more than listed.' }) truncated!: boolean;
}

export function organizationVolumeDto(volume: OwnedVolume): OrganizationVolumeDto {
  return Object.assign(volumeDto(volume), {
    application: volume.application && { ...volume.application },
    database: volume.database && { ...volume.database },
    project: { ...volume.project },
    environment: { ...volume.environment },
    backup: volume.backup && backupStandingDto(volume.backup),
    restore: volume.restore && { ...volume.restore, at: volume.restore.at.toISOString() },
  });
}
