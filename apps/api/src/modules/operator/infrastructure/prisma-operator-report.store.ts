import { Injectable } from '@nestjs/common';
import type { OrganizationSuspension } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { organizationSuspension } from '../../organizations/infrastructure/prisma-organization-suspension.store';
import type { OperatorReportStore, SystemEvent } from '../application/ports';

/** The operator's reports: lists across organizations in the operator's scope, SELECT only. */
@Injectable()
export class PrismaOperatorReportStore implements OperatorReportStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  organizations(): Promise<{ id: string; slug: string; suspension: OrganizationSuspension }[]> {
    return this.database.runOperator(async () =>
      (
        await this.database.client.organization.findMany({
          select: {
            id: true,
            slug: true,
            suspensionReason: true,
            suspendedWith: { select: { id: true, suspensionReason: true } },
          },
          orderBy: { id: 'asc' },
        })
      ).map((row) => ({ id: row.id, slug: row.slug, suspension: organizationSuspension(row) })),
    );
  }

  usage(
    organizationId: string,
    since: Date,
    until: Date,
  ): Promise<{ servers: number; deployments: number }> {
    return this.database.runTenant(organizationId, async () => ({
      servers: await this.database.client.node.count({
        where: { organizationId, status: { not: 'removed' } },
      }),
      deployments: await this.database.client.deployment.count({
        where: { organizationId, startedAt: { gte: since, lte: until } },
      }),
    }));
  }

  systemEvents(
    since: Date | undefined,
    after: { readonly createdAt: Date; readonly id: string } | undefined,
    limit: number,
  ): Promise<SystemEvent[]> {
    return this.database.runOperator(async () =>
      (
        await this.database.client.auditEvent.findMany({
          where: {
            organizationId: null,
            ...(since ? { createdAt: { gte: since } } : {}),
            // After the last event read: a later time, or the same time and a greater id.
            ...(after
              ? {
                  OR: [
                    { createdAt: { gt: after.createdAt } },
                    { createdAt: after.createdAt, id: { gt: after.id } },
                  ],
                }
              : {}),
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: limit,
        })
      ).map((row) => ({
        id: row.id,
        createdAt: row.createdAt,
        actorKind: row.actorKind,
        actorId: row.actorId,
        ip: row.ip,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        metadata:
          typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata)
            ? (row.metadata as Record<string, unknown>)
            : {},
      })),
    );
  }
}
