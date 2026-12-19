import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, Length, Matches, ValidateIf } from 'class-validator';

import type { OwnedVolume } from '../domain/volumes';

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
}
export class OrganizationVolumeListDto {
  @ApiProperty({ type: [OrganizationVolumeDto], description: 'The fullest first, at most 200.' })
  items!: OrganizationVolumeDto[];
  @ApiProperty({ description: 'True when there are more than listed.' }) truncated!: boolean;
}

export function organizationVolumeDto(volume: OwnedVolume): OrganizationVolumeDto {
  return Object.assign(volumeDto(volume), {
    application: volume.application && { ...volume.application },
    database: volume.database && { ...volume.database },
    project: { ...volume.project },
    environment: { ...volume.environment },
  });
}
