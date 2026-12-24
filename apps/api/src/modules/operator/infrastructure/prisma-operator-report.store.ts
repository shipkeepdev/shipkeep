import { Injectable } from '@nestjs/common';
import type { OrganizationSuspension } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { organizationSuspension } from '../../organizations/domain/organization-suspension';
import type { OperatorReportStore, SystemEvent } from '../application/ports';
import type { Journey, JourneyStep } from '../domain/journey';

/** The audit events that mark a step, whichever came first. */
const MARKS: ReadonlyMap<string, JourneyStep> = new Map([
  // A pairing (ADR 0043), or a join token asked for by hand.
  ['fleet.server_pairing.opened', 'server_asked'],
  ['fleet.join_token.issued', 'server_asked'],
  ['fleet.node.ready', 'server_ready'],
  ['application.created', 'application'],
  ['deployment.queued', 'deployment'],
]);

/** The operator's reports: lists across organizations in the operator's scope, SELECT only. */
@Injectable()
export class PrismaOperatorReportStore implements OperatorReportStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  organizations(): Promise<
    { id: string; slug: string; createdAt: Date; suspension: OrganizationSuspension }[]
  > {
    return this.database.runOperator(async () =>
      (
        await this.database.client.organization.findMany({
          select: {
            id: true,
            slug: true,
            createdAt: true,
            suspensionReason: true,
            suspendedWith: { select: { id: true, suspensionReason: true } },
          },
          orderBy: { id: 'asc' },
        })
      ).map((row) => ({
        id: row.id,
        slug: row.slug,
        createdAt: row.createdAt,
        suspension: organizationSuspension(row),
      })),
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

  journey(organizationId: string): Promise<Pick<Journey, 'reached' | 'failedDeployments'>> {
    return this.database.runTenant(organizationId, async () => {
      const events = this.database.client.auditEvent;
      const reached: Partial<Record<JourneyStep, Date>> = {};
      const first = await events.groupBy({
        by: ['action'],
        where: { organizationId, action: { in: [...MARKS.keys()] } },
        _min: { createdAt: true },
        orderBy: { _min: { createdAt: 'asc' } },
      });
      for (const { action, _min } of first) {
        const step = MARKS.get(action);
        if (step && _min.createdAt) reached[step] ??= _min.createdAt;
      }
      const online = await events.findFirst({
        where: {
          organizationId,
          action: 'deployment.advanced',
          metadata: { path: ['to'], equals: 'succeeded' },
        },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      });
      if (online) reached.online = online.createdAt;
      const failedDeployments = await events.count({
        where: {
          organizationId,
          action: 'deployment.failed',
          ...(online ? { createdAt: { lt: online.createdAt } } : {}),
        },
      });
      return { reached, failedDeployments };
    });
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
