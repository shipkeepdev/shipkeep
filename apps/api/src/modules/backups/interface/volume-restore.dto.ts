import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateNested,
} from 'class-validator';

import { DeploymentDto } from '../../deployments/interface/deployment.dto';
import { type Restore, RESTORE_STATES } from '../domain/restore';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;

export class VolumeToRestoreDto {
  @ApiProperty({
    minLength: 3,
    maxLength: 40,
    description: 'A name of `volumes` in the configuration of the release that serves.',
  })
  @IsString()
  @Length(3, 40)
  @Matches(NAME)
  name!: string;
  @ApiProperty({ format: 'uuid', description: 'A backup of a volume that succeeded.' })
  @Length(36, 36)
  @Matches(UUID)
  backupId!: string;
}
export class RestoreVolumesDto {
  @ApiProperty({
    type: [VolumeToRestoreDto],
    minItems: 1,
    maxItems: 15,
    description:
      'The backup that fills each volume. On another server, every volume the application has.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(15)
  @ValidateNested({ each: true })
  @Type(() => VolumeToRestoreDto)
  volumes!: VolumeToRestoreDto[];
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Where the application runs afterwards; the server of its data when left out.',
  })
  @IsOptional()
  @Length(36, 36)
  @Matches(UUID)
  serverId?: string;
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `volume.restore` on this application (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}

export class ApplicationRestoreDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) backupId!: string;
  @ApiProperty({ description: 'The volume it replaces, by its name in the configuration.' })
  volumeName!: string;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The volume it fills; null once that one is deleted.',
  })
  volumeId!: string | null;
  @ApiProperty({
    enum: RESTORE_STATES,
    description:
      'restoring: the data goes into a new volume, and the application runs as before. switching: the deployment starts it on that volume.',
  })
  state!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Why it failed, in words.' })
  failure!: string | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The deployment that does it, which can be cancelled like another.',
  })
  deploymentId!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) endedAt!: string | null;
}
export class ApplicationRestoreListDto {
  @ApiProperty({ type: [ApplicationRestoreDto], description: 'The last 50, the latest first.' })
  items!: ApplicationRestoreDto[];
}
export class VolumesRestoringDto {
  @ApiProperty({ type: DeploymentDto }) deployment!: DeploymentDto;
  @ApiProperty({ type: [ApplicationRestoreDto] }) restores!: ApplicationRestoreDto[];
}

export function applicationRestoreDto(restore: Restore): ApplicationRestoreDto {
  return {
    id: restore.id,
    backupId: restore.backupId,
    volumeName: restore.volumeName,
    volumeId: restore.volumeId,
    state: restore.state,
    failure: restore.failure,
    deploymentId: restore.deploymentId,
    createdAt: restore.createdAt.toISOString(),
    endedAt: restore.endedAt?.toISOString() ?? null,
  };
}
