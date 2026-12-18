import { ApiProperty } from '@nestjs/swagger';
import {
  LEGAL_DOCUMENTS,
  LEGAL_VERSION,
  type LegalDocument,
  type LegalDocumentVersion,
  type LegalSettings,
} from '@shipkeep/domain';
import { IsIn, IsString, Matches } from 'class-validator';

/** A legal document's current version, and where it can be read. */
export class LegalDocumentDto {
  @ApiProperty({ enum: LEGAL_DOCUMENTS }) document!: LegalDocument;
  @ApiProperty({
    format: 'uri',
    maxLength: 2048,
    description: "The text of this version, on the operator's site.",
  })
  url!: string;
  @ApiProperty({ minLength: 1, maxLength: 64, pattern: LEGAL_VERSION.source }) version!: string;
}

/** The documents this installation asks for; null for each it does not (ADR 0037, section 9). */
export class LegalDocumentsDto {
  @ApiProperty({
    type: LegalDocumentDto,
    nullable: true,
    description:
      'The terms of service: every account accepts them, at sign-up and when they change.',
  })
  terms!: LegalDocumentDto | null;
  @ApiProperty({
    type: LegalDocumentDto,
    nullable: true,
    description: 'The privacy policy: information, shown and linked, never accepted.',
  })
  privacy!: LegalDocumentDto | null;
  @ApiProperty({
    type: LegalDocumentDto,
    nullable: true,
    description:
      'The data processing agreement: an owner accepts it for an organization, at its creation and when it changes.',
  })
  dpa!: LegalDocumentDto | null;
}

/** The version a person accepts: the current one, as `GET /auth/options` gave it. */
export class AcceptTermsDto {
  @ApiProperty({ enum: ['terms'], description: 'What an account accepts for itself.' })
  @IsIn(['terms'])
  document!: 'terms';
  @ApiProperty({ minLength: 1, maxLength: 64, pattern: LEGAL_VERSION.source })
  @IsString()
  @Matches(LEGAL_VERSION)
  version!: string;
}

/** An organization's data processing agreement, and whether it accepted the current version. */
export class OrganizationDpaDto {
  @ApiProperty({
    type: LegalDocumentDto,
    nullable: true,
    description: 'The current DPA; null when this installation asks for none.',
  })
  dpa!: LegalDocumentDto | null;
  @ApiProperty({
    description:
      'Whether an owner accepted the current version for the organization. Until then it refuses new work (409 dpa_acceptance_required). True when no DPA is asked.',
  })
  accepted!: boolean;
  @ApiProperty({ description: 'Whether this account may accept it: owners only.' })
  canAccept!: boolean;
}

/** The DPA version an owner accepts for the organization. */
export class AcceptDpaDto {
  @ApiProperty({ minLength: 1, maxLength: 64, pattern: LEGAL_VERSION.source })
  @IsString()
  @Matches(LEGAL_VERSION)
  version!: string;
}

export function legalDocumentDto(document: LegalDocumentVersion): LegalDocumentDto {
  return { document: document.document, url: document.url, version: document.version };
}

export function legalDocumentsDto(settings: LegalSettings): LegalDocumentsDto {
  const shown = (document: LegalDocumentVersion | undefined) =>
    document ? legalDocumentDto(document) : null;
  return {
    terms: shown(settings.terms),
    privacy: shown(settings.privacy),
    dpa: shown(settings.dpa),
  };
}
