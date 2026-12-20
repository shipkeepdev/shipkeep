import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type {
  CancelledDeployment,
  OrganizationDeletionState,
  OrganizationDeletionStore,
} from '../application/ports';

import { deletionRequestTime } from './deletion-request-time';

/** A deletion cancels the deployments that have not started; one under way finishes. */
const CANCELLED_ERROR = 'organization_deleting';

@Injectable()
export class PrismaOrganizationDeletionStore implements OrganizationDeletionStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  tenant<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.database.runTenant(organizationId, work);
  }

  async lock(organizationId: string): Promise<OrganizationDeletionState | null> {
    const rows = await this.database.client.$queryRaw<
      {
        slug: string;
        deletion_requested_at: Date | null;
        purge_at: Date | null;
        purge_started_at: Date | null;
      }[]
    >`SELECT slug, deletion_requested_at, purge_at, purge_started_at FROM organizations
      WHERE id = ${organizationId}::uuid FOR UPDATE`;
    const row = rows.at(0);
    return row
      ? {
          slug: row.slug,
          deletionRequestedAt: row.deletion_requested_at,
          purgeAt: row.purge_at,
          purgeStartedAt: row.purge_started_at,
        }
      : null;
  }

  state(organizationId: string): Promise<OrganizationDeletionState | null> {
    return this.database.client.organization.findFirst({
      where: { id: organizationId },
      select: { slug: true, deletionRequestedAt: true, purgeAt: true, purgeStartedAt: true },
    });
  }

  enrolledServers(organizationId: string): Promise<number> {
    return this.database.client.node.count({
      where: { organizationId, status: { not: 'removed' } },
    });
  }

  async cancelQueuedDeployments(organizationId: string, now: Date): Promise<CancelledDeployment[]> {
    return this.database.client.$queryRaw<CancelledDeployment[]>`
      UPDATE deployments AS d
      SET state = 'cancelled', finished_at = ${now}, updated_at = ${now}, error = ${CANCELLED_ERROR}
      FROM applications AS a
      WHERE d.organization_id = ${organizationId}::uuid AND d.state = 'queued'
        AND a.organization_id = d.organization_id AND a.id = d.application_id
      RETURNING d.id, d.application_id AS "applicationId", a.project_id AS "projectId",
        a.environment_id AS "environmentId", d.release_id AS "releaseId"`;
  }

  requestTime(): Promise<Date> {
    return deletionRequestTime(this.database.client);
  }

  async markDeleting(organizationId: string, purgeAt: Date, requestedAt: Date): Promise<void> {
    await this.database.client.organization.update({
      where: { id: organizationId },
      data: { deletionRequestedAt: requestedAt, purgeAt, updatedAt: requestedAt },
    });
  }

  async cancelDeletion(organizationId: string, now: Date): Promise<void> {
    await this.database.client.organization.update({
      where: { id: organizationId },
      data: { deletionRequestedAt: null, purgeAt: null, updatedAt: now },
    });
  }

  async markPurgeStarted(organizationId: string, now: Date): Promise<void> {
    await this.database.client.organization.update({
      where: { id: organizationId },
      data: { purgeStartedAt: now, updatedAt: now },
    });
  }
}
