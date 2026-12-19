import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, Length, Matches } from 'class-validator';

import { VolumePathDto } from '../../deployments/interface/organization-volume.dto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class VolumeBackupPathDto extends VolumePathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) backupId!: string;
}
export class CreateVolumeBackupDto {
  @ApiPropertyOptional({
    description:
      'Pause the application while its volume is read, 15 minutes at most, so that its files stand still: use it for SQLite. As volumes[].backup.pause says when left out, false without one.',
  })
  @IsOptional()
  @IsBoolean()
  pause?: boolean;
}
export class RemoveVolumeBackupDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `volume_backup.delete` on this backup (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}
