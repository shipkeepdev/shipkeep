import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

import { ReauthenticateMfaDto } from '../../identity/interface/mfa.dto';
import type { ProviderOffers } from '../application/connected-providers';
import type { ServerChoice } from '../application/server-orders';
import type {
  ServerDeletionState,
  ServerOrderRecord,
  ServerOrderState,
} from '../domain/server-order';
import {
  type ConnectedProvider,
  SERVER_PROVIDERS,
  type ServerProviderName,
} from '../domain/server-provider';

/** What a provider calls its types and its places. */
const PROVIDER_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** In hundredths: far above any server, and what the database holds. */
const MAX_PRICE = 1_000_000_000;
const MAX_PUBLIC_KEYS = 20;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class ProviderOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
}
export class ServerProviderPathDto extends ProviderOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) providerId!: string;
}

export class ServerOrderPathDto extends ProviderOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) orderId!: string;
}
export class ListServerOrdersQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Only the order this server came from, removed or not.',
  })
  @IsOptional()
  @Length(36, 36)
  @Matches(UUID)
  nodeId?: string;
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
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: MAX_PRICE,
    description: 'Without tax, in hundredths of the currency.',
  })
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  net!: number;
  @ApiProperty({
    type: 'integer',
    minimum: 0,
    maximum: MAX_PRICE,
    description: 'With tax, in hundredths of the currency.',
  })
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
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

/** What the owner read on the page, and confirms. The price is a limit: more than it is refused. */
export class OrderServerDto extends ReauthenticateMfaDto {
  @ApiProperty({ minLength: 3, maxLength: 40, description: 'The name of the server.' })
  @IsString()
  @MaxLength(40)
  name!: string;
  @ApiProperty({ maxLength: 63 }) @IsString() @MaxLength(63) @Matches(PROVIDER_NAME) type!: string;
  @ApiProperty({ maxLength: 63 }) @IsString() @MaxLength(63) @Matches(PROVIDER_NAME) place!: string;
  @ApiProperty({ pattern: '^[A-Z]{3}$' }) @IsString() @Matches(/^[A-Z]{3}$/) currency!: string;
  @ApiProperty({
    type: MonthlyPriceDto,
    description: 'The price that was shown. The order is refused if it went up.',
  })
  @ValidateNested()
  @Type(() => MonthlyPriceDto)
  monthly!: MonthlyPriceDto;
  @ApiProperty({
    type: [Number],
    maxItems: MAX_PUBLIC_KEYS,
    description: 'Public keys the owner has at the provider, which open the server to them.',
  })
  @IsArray()
  @ArrayMaxSize(MAX_PUBLIC_KEYS)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  publicKeys!: number[];
}

export class ServerOrderDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: SERVER_PROVIDERS, enumName: 'ServerProviderName' })
  provider!: ServerProviderName;
  @ApiProperty() name!: string;
  @ApiProperty() type!: string;
  @ApiProperty() place!: string;
  @ApiProperty({ description: 'The city of the place.' }) city!: string;
  @ApiProperty({ pattern: '^[A-Z]{3}$' }) currency!: string;
  @ApiProperty({ type: MonthlyPriceDto }) monthly!: MonthlyPriceDto;
  @ApiProperty({
    enum: ['sending', 'created', 'refused', 'unknown'],
    description:
      'sending: the answer of the provider is not known yet. unknown: it was lost, and the key that could tell is gone.',
  })
  state!: ServerOrderState;
  @ApiProperty({ type: String, nullable: true, description: 'Why no server was created: a code.' })
  refusal!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'The public IPv4 address.' })
  address!: string | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The pairing that says where the installation is; null some time after its hour.',
  })
  pairingId!: string | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The server it became, once it joined. It may have been removed since.',
  })
  nodeId!: string | null;
  @ApiProperty({
    enum: ['sending', 'done', 'refused'],
    nullable: true,
    description:
      'Its deletion at the provider, once an owner asked. sending: asked until the provider answers. refused: it is still there, or nobody can tell.',
  })
  deletion!: ServerDeletionState | null;
  @ApiProperty({ type: String, nullable: true, description: 'Why it was not deleted: a code.' })
  deletionRefusal!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class ServerOrdersListDto {
  @ApiProperty({ type: [ServerOrderDto], description: 'The newest first, twenty at most.' })
  items!: ServerOrderDto[];
}

export class DeleteOrderedServerDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `provider_server.delete` on this order (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}

export function serverChoice(body: OrderServerDto): ServerChoice {
  const { name, type, place, currency, monthly, publicKeys } = body;
  return { name, type, place, currency, monthly, publicKeys };
}

export function serverOrderDto(order: ServerOrderRecord): ServerOrderDto {
  return {
    id: order.id,
    provider: order.provider,
    name: order.name,
    type: order.type,
    place: order.place,
    city: order.city,
    currency: order.currency,
    monthly: { ...order.monthly },
    state: order.state,
    refusal: order.refusal,
    address: order.address,
    pairingId: order.pairingId,
    nodeId: order.nodeId,
    deletion: order.deletion,
    deletionRefusal: order.deletionRefusal,
    createdAt: order.createdAt.toISOString(),
  };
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
