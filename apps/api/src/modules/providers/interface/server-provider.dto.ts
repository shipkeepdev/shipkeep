import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsString, Length, Matches, MaxLength } from 'class-validator';

import { ReauthenticateMfaDto } from '../../identity/interface/mfa.dto';
import type { ProviderOffers } from '../application/connected-providers';
import {
  type ConnectedProvider,
  SERVER_PROVIDERS,
  type ServerProviderName,
} from '../domain/server-provider';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class ProviderOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
}
export class ServerProviderPathDto extends ProviderOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) providerId!: string;
}

export class ConnectServerProviderDto extends ReauthenticateMfaDto {
  @ApiProperty({ enum: SERVER_PROVIDERS, enumName: 'ServerProviderName' })
  @IsIn(SERVER_PROVIDERS)
  provider!: ServerProviderName;
  @ApiProperty({
    maxLength: 256,
    writeOnly: true,
    format: 'password',
    description: "A key of the provider's API that reads and writes, for a project of its own.",
  })
  @IsString()
  @MaxLength(256)
  key!: string;
}

export class ServerProviderDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: SERVER_PROVIDERS, enumName: 'ServerProviderName' })
  provider!: ServerProviderName;
  @ApiProperty({ description: 'The last four characters of the key, which is never returned.' })
  keyHint!: string;
  @ApiProperty({ format: 'date-time', description: 'When the key was tried, and could write.' })
  triedAt!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class ServerProvidersListDto {
  @ApiProperty({ type: [ServerProviderDto] }) items!: ServerProviderDto[];
}

export class MonthlyPriceDto {
  @ApiProperty({ minimum: 0, description: 'Without tax, in hundredths of the currency.' })
  net!: number;
  @ApiProperty({ minimum: 0, description: 'With tax, in hundredths of the currency.' })
  gross!: number;
}
export class ServerPlaceDto {
  @ApiProperty() id!: string;
  @ApiProperty() city!: string;
  @ApiProperty({ pattern: '^[A-Z]{2}$' }) country!: string;
}
export class ServerOfferDto {
  @ApiProperty() type!: string;
  @ApiProperty({ description: 'The identifier of its place.' }) place!: string;
  @ApiProperty({ minimum: 1 }) processors!: number;
  @ApiProperty({ description: 'Processors of its own, not shared with other customers.' })
  dedicated!: boolean;
  @ApiProperty({ enum: ['x86', 'arm'] }) architecture!: 'x86' | 'arm';
  @ApiProperty() memoryGb!: number;
  @ApiProperty() diskGb!: number;
  @ApiProperty({
    type: MonthlyPriceDto,
    description: 'What a month costs at most, public IPv4 address included.',
  })
  monthly!: MonthlyPriceDto;
  @ApiProperty({ description: 'False when the place has none left for the moment.' })
  available!: boolean;
}
export class ProviderPublicKeyDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
}
export class ServerOffersDto {
  @ApiProperty({ pattern: '^[A-Z]{3}$' }) currency!: string;
  @ApiProperty({ type: [ServerPlaceDto] }) places!: ServerPlaceDto[];
  @ApiProperty({ type: [ServerOfferDto], description: 'The cheapest first.' })
  offers!: ServerOfferDto[];
  @ApiProperty({
    type: [ProviderPublicKeyDto],
    description: 'The public keys the owner has at the provider.',
  })
  publicKeys!: ProviderPublicKeyDto[];
}

export function serverProviderDto(connected: ConnectedProvider): ServerProviderDto {
  return {
    id: connected.id,
    provider: connected.provider,
    keyHint: connected.keyHint,
    triedAt: connected.triedAt.toISOString(),
    createdAt: connected.createdAt.toISOString(),
  };
}

export function serverOffersDto({ catalogue, publicKeys }: ProviderOffers): ServerOffersDto {
  return {
    currency: catalogue.currency,
    places: catalogue.places.map(({ id, city, country }) => ({ id, city, country })),
    offers: catalogue.offers.map((offer) => ({ ...offer, monthly: { ...offer.monthly } })),
    publicKeys: publicKeys.map(({ id, name }) => ({ id, name })),
  };
}
