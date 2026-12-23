import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ACTOR_PROGRAMS, type ActorKind, type ActorProgram } from '@shipkeep/domain';
import { Type } from 'class-transformer';
import { IsInt, IsISO8601, Length, Matches, Max, Min, ValidateIf } from 'class-validator';

import type { AuditFilter } from '../application/audit-event-reader';
import type { AuditLine } from '../application/audit-queries';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ACTOR_KINDS = ['user', 'api_token', 'system', 'node', 'operator'] as const;
const ACTOR_KIND = `(?:${ACTOR_KINDS.join('|')})`;
/** One to five actor kinds, separated by commas. */
const ACTOR_KIND_LIST = new RegExp(`^${ACTOR_KIND}(?:,${ACTOR_KIND}){0,4}$`);
const optional = () => ValidateIf((_object: unknown, value: unknown) => value !== undefined);

export class AuditOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
}
export class AuditFilterDto {
  @ApiPropertyOptional({ pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$', maxLength: 128 })
  @optional()
  @Length(3, 128)
  @Matches(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/)
  action?: string;
  @ApiPropertyOptional({ pattern: '^[a-z][a-z0-9_]{0,63}$' })
  @optional()
  @Matches(/^[a-z][a-z0-9_]{0,63}$/)
  targetType?: string;
  @ApiPropertyOptional({ maxLength: 128, pattern: '^[A-Za-z0-9._:/-]{1,128}$' })
  @optional()
  @Matches(/^[A-Za-z0-9._:/-]{1,128}$/)
  targetId?: string;
  @ApiPropertyOptional({ maxLength: 128, pattern: '^[A-Za-z0-9._:/-]{1,128}$' })
  @optional()
  @Matches(/^[A-Za-z0-9._:/-]{1,128}$/)
  actorId?: string;
  @ApiPropertyOptional({
    description:
      'Actor kinds, separated by commas: `user,api_token,operator` shows what people did.',
    example: 'user,api_token,operator',
    pattern: ACTOR_KIND_LIST.source,
  })
  @optional()
  @Matches(ACTOR_KIND_LIST)
  actorKinds?: string;
  @ApiPropertyOptional({ format: 'date-time', description: 'Inclusive lower bound.' })
  @optional()
  @IsISO8601({ strict: true, strictSeparator: true })
  from?: string;
  @ApiPropertyOptional({ format: 'date-time', description: 'Exclusive upper bound.' })
  @optional()
  @IsISO8601({ strict: true, strictSeparator: true })
  to?: string;
}
export class AuditPageQueryDto extends AuditFilterDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @optional()
  @Length(36, 36)
  @Matches(UUID)
  cursor?: string;
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 100, default: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 100;
}
export class AuditTokenDto {
  @ApiProperty() name!: string;
  @ApiProperty({ format: 'uuid', description: 'The account that made it.' }) userId!: string;
}
export class AuditEventDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() action!: string;
  @ApiProperty({ enum: ['user', 'api_token', 'system', 'node', 'operator'] }) actorKind!: string;
  @ApiProperty({ type: String, nullable: true }) actorId!: string | null;
  @ApiProperty({ type: String, nullable: true }) ip!: string | null;
  @ApiProperty({
    enum: ACTOR_PROGRAMS,
    nullable: true,
    description:
      'For an API token: `cli` for the command line, `mcp` for an assistant through its MCP server. The program says it of itself, so it is not a proof.',
  })
  through!: ActorProgram | null;
  @ApiProperty({
    type: AuditTokenDto,
    nullable: true,
    description:
      'For an API token: its name and whose it is. Null once the token went with its account.',
  })
  token!: AuditTokenDto | null;
  @ApiProperty() targetType!: string;
  @ApiProperty() targetId!: string;
  @ApiProperty({ type: 'object', additionalProperties: true }) metadata!: Record<string, unknown>;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class AuditEventPageDto {
  @ApiProperty({ type: [AuditEventDto] }) items!: AuditEventDto[];
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) nextCursor!: string | null;
}

export function auditFilter(query: AuditFilterDto): AuditFilter {
  return {
    ...(query.action ? { action: query.action } : {}),
    ...(query.targetType ? { targetType: query.targetType } : {}),
    ...(query.targetId ? { targetId: query.targetId } : {}),
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.actorKinds
      ? {
          actorKinds: [...new Set(query.actorKinds.split(','))].filter((kind): kind is ActorKind =>
            (ACTOR_KINDS as readonly string[]).includes(kind),
          ),
        }
      : {}),
    ...(query.from ? { from: new Date(query.from) } : {}),
    ...(query.to ? { to: new Date(query.to) } : {}),
  };
}
export function auditEventDto(record: AuditLine): AuditEventDto {
  return {
    id: record.id,
    action: record.action,
    actorKind: record.actorKind,
    actorId: record.actorId,
    ip: record.ip,
    through: record.through,
    token: record.token && { name: record.token.name, userId: record.token.userId },
    targetType: record.targetType,
    targetId: record.targetId,
    metadata: { ...record.metadata },
    createdAt: record.createdAt.toISOString(),
  };
}
