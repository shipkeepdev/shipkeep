import { ApiProperty } from '@nestjs/swagger';
import { IsString, Length, MaxLength } from 'class-validator';

import { ReauthenticateMfaDto } from '../../identity/interface/mfa.dto';

/** The password and the second factor, for an export or a cancellation. */
export class ExportRequestDto extends ReauthenticateMfaDto {}

/** The password, the second factor and a confirmation token, for a deletion or its cancellation. */
export class DeletionRequestDto extends ReauthenticateMfaDto {
  @ApiProperty({
    maxLength: 2048,
    writeOnly: true,
    description: 'A confirmation token of the deletion (SPEC 3.6), issued for the name typed.',
  })
  @IsString()
  @Length(1, 2048)
  @MaxLength(2048)
  confirmation!: string;
}

export class DeletionScheduledDto {
  @ApiProperty({ format: 'date-time', description: 'When the purge runs, unless it is cancelled.' })
  purgeAt!: string;
}

export class OrganizationDeletionDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When an owner asked for the deletion; null when it is not being deleted.',
  })
  requestedAt!: string | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When it is purged, unless an owner cancels before; null when not deleting.',
  })
  purgeAt!: string | null;
}
