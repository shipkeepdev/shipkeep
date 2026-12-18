import { ApiProperty } from '@nestjs/swagger';

import type { QuotaUsage } from '../application/usage-queries';
import { ORGANIZATION_QUOTAS, type OrganizationQuota } from '../domain/quota';

export class QuotaUsageDto {
  @ApiProperty({
    enum: ORGANIZATION_QUOTAS,
    description:
      '`servers` enrolled; `registry`, bytes of images in the registry; `logs`, log bytes of the UTC day; `deployments` of the last hour, rollbacks not counted; `api_requests` of this minute.',
  })
  quota!: OrganizationQuota;

  @ApiProperty({ type: 'integer', minimum: 0 }) used!: number;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'Null: no limit. At the limit, new work is refused and nothing that runs stops.',
  })
  limit!: number | null;

  @ApiProperty({ type: 'integer', nullable: true, description: 'Null: no limit.' })
  remaining!: number | null;

  @ApiProperty({
    format: 'date-time',
    required: false,
    description: "The registry: when the organization's images were last measured.",
  })
  measuredAt?: string;

  @ApiProperty({
    format: 'date-time',
    required: false,
    description:
      "The logs: when today's volume was reached; logs after it are dropped until the UTC day ends.",
  })
  reachedAt?: string;
}

export class OrganizationUsageDto {
  @ApiProperty({ type: [QuotaUsageDto] }) quotas!: QuotaUsageDto[];
}

export class OrganizationAllowanceDto {
  @ApiProperty({ type: 'integer', minimum: 0, description: 'Organizations the account owns.' })
  owned!: number;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'How many it may own: its own limit or the installation’s; null for none.',
  })
  limit!: number | null;

  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'How many more it may create or receive; null for no limit.',
  })
  remaining!: number | null;
}

export function organizationUsageDto(quotas: readonly QuotaUsage[]): OrganizationUsageDto {
  return {
    quotas: quotas.map((usage) => ({
      quota: usage.quota,
      used: usage.used,
      limit: usage.limit,
      remaining: usage.remaining,
      ...(usage.measuredAt ? { measuredAt: usage.measuredAt.toISOString() } : {}),
      ...(usage.reachedAt ? { reachedAt: usage.reachedAt.toISOString() } : {}),
    })),
  };
}
