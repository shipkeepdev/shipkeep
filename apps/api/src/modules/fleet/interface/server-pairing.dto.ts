import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { isPublicAddress } from '../../../platform/net/public-address';
import { ReauthenticateMfaDto } from '../../identity/interface/mfa.dto';
import type { OpenedPairing } from '../application/pairing-lifecycle';
import type { PairingAnswer } from '../application/pairing-requests';
import type { PairingView } from '../application/server-pairings';
import { nodeNameFromHostname } from '../domain/node';
import { publicPeerAddress } from '../domain/node-address';
import {
  CANDIDATE_ARCHITECTURES,
  CANDIDATE_HOSTNAME,
  CANDIDATE_SYSTEM,
  type CandidateFacts,
  type CandidateState,
  MAX_CANDIDATES,
  MAX_PROCESSORS,
  MAX_WRONG_CODES,
  PAIRING_STEPS,
  type PairingCandidate,
  type PairingStep,
} from '../domain/server-pairing';

import { FleetOrganizationPathDto } from './fleet-administration.dto';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class ServerPairingPathDto extends FleetOrganizationPathDto {
  @ApiProperty({ format: 'uuid' })
  @Matches(UUID)
  pairingId!: string;
}

export class ServerPairingOpenedDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    pattern: '^[A-Za-z0-9_-]{22}$',
    description:
      'What the command carries, shown once. It lets a server ask to join, and nothing more.',
  })
  reference!: string;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
  @ApiProperty({
    pattern: '^sha256:[0-9a-f]{64}$',
    description: 'Installation CA fingerprint that the command pins.',
  })
  caFingerprint!: string;
  @ApiProperty({ description: 'host:port of the agent gateway, which the command pins.' })
  gatewayAddress!: string;
}

/** What a server says of itself. Nothing of it is verified. */
export class ServerFactsDto {
  @ApiProperty({ maxLength: 253, pattern: CANDIDATE_HOSTNAME.source })
  @IsString()
  @Matches(CANDIDATE_HOSTNAME)
  hostname!: string;
  @ApiProperty({ maxLength: 64, pattern: CANDIDATE_SYSTEM.source, example: 'Ubuntu 24.04.4 LTS' })
  @IsString()
  @Matches(CANDIDATE_SYSTEM)
  system!: string;
  @ApiProperty({ enum: CANDIDATE_ARCHITECTURES })
  @IsIn(CANDIDATE_ARCHITECTURES)
  architecture!: string;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: MAX_PROCESSORS })
  @IsInt()
  @Min(1)
  @Max(MAX_PROCESSORS)
  processors!: number;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  memoryBytes!: number;
  @ApiProperty({ type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  diskFreeBytes!: number;
  @ApiProperty({ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  diskTotalBytes!: number;
}

export class PairingServerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: ['waiting', 'confirmed', 'refused'] }) state!: CandidateState;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Where its request came from, which the server cannot choose.',
  })
  sourceAddress!: string | null;
  @ApiProperty({ type: ServerFactsDto }) facts!: CandidateFacts;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'A name taken from its host name, when that makes a valid one.',
  })
  suggestedName!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The address its request came from, when it is a public one.',
  })
  suggestedPublicAddress!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'The name it was accepted under.' })
  name!: string | null;
  @ApiProperty({ type: String, nullable: true }) publicAddress!: string | null;
  @ApiProperty({ format: 'date-time' }) presentedAt!: string;
  @ApiProperty({
    type: String,
    enum: PAIRING_STEPS,
    nullable: true,
    description: 'What its installer puts in place now, in that order; null before it began.',
  })
  step!: PairingStep | null;
  @ApiProperty({
    description:
      'The installer stopped at that step, and its terminal says why. The same command, run ' +
      'again, goes on from there.',
  })
  stopped!: boolean;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'The server it became, once its agent joined.',
  })
  nodeId!: string | null;
}
export class ServerPairingDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    enum: ['open', 'confirmed', 'ended', 'expired'],
    description:
      'open: servers can present themselves. confirmed: one was accepted, and installs. ended: ' +
      'refused, or five wrong codes. expired: its hour is over.',
  })
  state!: 'open' | 'confirmed' | 'ended' | 'expired';
  @ApiProperty({
    format: 'date-time',
    description: 'An hour after it was opened, then an hour after a server was accepted.',
  })
  expiresAt!: string;
  @ApiProperty({ type: 'integer', minimum: 0, maximum: MAX_WRONG_CODES }) attemptsLeft!: number;
  @ApiProperty({
    type: [PairingServerDto],
    maxItems: MAX_CANDIDATES,
    description: 'The servers that presented themselves. Their codes are never returned.',
  })
  servers!: PairingServerDto[];
}

const TYPED_CODE = {
  maxLength: 32,
  writeOnly: true,
  example: 'KTR-HXB',
  description: "The six letters the server's own terminal shows; case, spaces and dash are free.",
} as const;

export class PairingCodeDto {
  @ApiProperty(TYPED_CODE) @IsString() @Length(1, 32) code!: string;
}
export class PairingCodeResultDto {
  @ApiProperty({
    enum: ['found', 'wrong'],
    description: 'wrong: the code designates no server of the pairing. The fifth one ends it.',
  })
  outcome!: 'found' | 'wrong';
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) serverId!: string | null;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'After a wrong code: how many more can be wrong before the pairing ends.',
  })
  attemptsLeft!: number | null;
}
export class AcceptServerDto extends ReauthenticateMfaDto {
  @ApiProperty(TYPED_CODE) @IsString() @Length(1, 32) code!: string;
  @ApiProperty({ minLength: 3, maxLength: 40, description: 'The name of the server.' })
  @IsString()
  @MaxLength(40)
  name!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    maxLength: 45,
    description: 'The public address its visitors reach; null for a server without one.',
  })
  @ValidateIf((_object, value) => value !== null)
  @IsString()
  @MaxLength(45)
  publicAddress!: string | null;
}

export class PresentServerDto {
  @ApiProperty({ pattern: '^[A-Za-z0-9_-]{22}$', writeOnly: true })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{22}$/)
  reference!: string;
  @ApiProperty({
    pattern: '^[a-f0-9]{64}$',
    writeOnly: true,
    description: 'SHA-256 of a secret of 32 bytes, in base64url, that the server drew and keeps.',
  })
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  secretHash!: string;
  @ApiProperty({ type: ServerFactsDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => ServerFactsDto)
  facts!: ServerFactsDto;
}
export class ServerPresentedDto {
  @ApiProperty({ pattern: '^[B-Z]{3}-[B-Z]{3}$', description: "For the server's terminal alone." })
  code!: string;
  @ApiProperty({
    pattern: '^sha256:[0-9a-f]{64}$',
    description:
      'Installation CA fingerprint. The installer compares it, and the next field, with what its ' +
      'command pins.',
  })
  caFingerprint!: string;
  @ApiProperty({ description: 'host:port of the agent gateway.' })
  gatewayAddress!: string;
}
export class PairingSecretDto {
  @ApiProperty({
    pattern: '^[A-Za-z0-9_-]{43}$',
    writeOnly: true,
    description: 'The secret whose hash the server presented.',
  })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  secret!: string;
}
export class PairingProgressDto extends PairingSecretDto {
  @ApiProperty({ enum: PAIRING_STEPS }) @IsIn(PAIRING_STEPS) step!: PairingStep;
  @ApiPropertyOptional({ default: false, description: 'The installer stops at this step.' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  stopped?: boolean;
}
export class PairingJoinTokenDto {
  @ApiProperty({ minLength: 43, maxLength: 43, description: 'Single-use enrollment secret.' })
  token!: string;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
}
export class PairingAnswerDto {
  @ApiProperty({
    enum: ['waiting', 'confirmed', 'refused', 'joined', 'expired'],
    description: 'joined: its agent enrolled, and the installer has nothing left to ask.',
  })
  state!: PairingAnswer['state'];
  @ApiProperty({ type: String, nullable: true, description: 'The name it was accepted under.' })
  name!: string | null;
}

export function serverPairingOpenedDto(
  opened: OpenedPairing,
  gatewayAddress: string,
): ServerPairingOpenedDto {
  return {
    id: opened.id,
    reference: opened.reference.expose(),
    expiresAt: opened.expiresAt.toISOString(),
    caFingerprint: opened.caFingerprint,
    gatewayAddress,
  };
}

export function serverPairingDto({ pairing, servers }: PairingView, now: Date): ServerPairingDto {
  const over = pairing.state !== 'ended' && pairing.expiresAt.getTime() <= now.getTime();
  return {
    id: pairing.id,
    state: over ? 'expired' : pairing.state,
    expiresAt: pairing.expiresAt.toISOString(),
    attemptsLeft: MAX_WRONG_CODES - pairing.wrongCodes,
    servers: servers.map(pairingServerDto),
  };
}

/** Everything the page shows of a server: neither its code nor the hash of its secret. */
function pairingServerDto(server: PairingCandidate): PairingServerDto {
  const address = server.sourceAddress ?? undefined;
  return {
    id: server.id,
    state: server.state,
    sourceAddress: server.sourceAddress,
    facts: server.facts,
    suggestedName: nodeNameFromHostname(server.facts.hostname) ?? null,
    suggestedPublicAddress: publicPeerAddress(address, isPublicAddress) ?? null,
    name: server.name,
    publicAddress: server.publicAddress,
    presentedAt: server.presentedAt.toISOString(),
    step: server.step,
    stopped: server.stopped,
    nodeId: server.nodeId,
  };
}
