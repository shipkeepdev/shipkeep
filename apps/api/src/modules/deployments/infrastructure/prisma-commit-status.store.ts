import { Injectable } from '@nestjs/common';
import { DEPLOYMENT_STATES } from '@shipkeep/domain';

import { Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { CommitDeployment, CommitStatusStore } from '../application/ports';
import { DEPLOYMENT_TRIGGERS } from '../domain/release';

const SELECT = {
  id: true,
  applicationId: true,
  state: true,
  trigger: true,
  planStop: true,
  planMaintenance: true,
  statusContext: true,
  release: { select: { commitSha: true } },
  application: {
    select: {
      name: true,
      projectId: true,
      environmentId: true,
      installationId: true,
      repositoryId: true,
      environment: { select: { name: true, project: { select: { slug: true } } } },
    },
  },
} satisfies Prisma.DeploymentSelect;

@Injectable()
export class PrismaCommitStatusStore implements CommitStatusStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async deployment(
    organizationId: string,
    deploymentId: string,
  ): Promise<CommitDeployment | undefined> {
    const row = await this.database.client.deployment.findFirst({
      where: { organizationId, id: deploymentId },
      select: SELECT,
    });
    return row ? commitDeployment(row) : undefined;
  }

  async name(organizationId: string, deploymentId: string, context: string): Promise<string> {
    // Once: of two jobs of one deployment, the second finds the first one's name.
    await this.database.client.deployment.updateMany({
      where: { organizationId, id: deploymentId, statusContext: null },
      data: { statusContext: context },
    });
    const row = await this.database.client.deployment.findFirst({
      where: { organizationId, id: deploymentId },
      select: { statusContext: true },
    });
    return row?.statusContext ?? context;
  }

  async newest(
    organizationId: string,
    of: { readonly applicationId: string; readonly commitSha: string; readonly context: string },
  ): Promise<CommitDeployment | undefined> {
    // Identifiers are UUIDv7, in the order deployments were queued: one at a time per application.
    const row = await this.database.client.deployment.findFirst({
      where: {
        organizationId,
        applicationId: of.applicationId,
        statusContext: of.context,
        release: { commitSha: of.commitSha },
      },
      orderBy: { id: 'desc' },
      select: SELECT,
    });
    return row ? commitDeployment(row) : undefined;
  }
}

type Row = Prisma.DeploymentGetPayload<{ select: typeof SELECT }>;

/** Undefined for a deployment of no commit, or of an application without a repository. */
function commitDeployment(row: Row): CommitDeployment | undefined {
  const { application, release } = row;
  const state = DEPLOYMENT_STATES.find((candidate) => candidate === row.state);
  const trigger = DEPLOYMENT_TRIGGERS.find((candidate) => candidate === row.trigger);
  if (!state || !trigger) throw new Error('Unknown deployment state or trigger in storage.');
  if (
    !release.commitSha ||
    application.installationId === null ||
    application.repositoryId === null
  )
    return undefined;
  return {
    deploymentId: row.id,
    applicationId: row.applicationId,
    projectId: application.projectId,
    environmentId: application.environmentId,
    state,
    trigger,
    plan: { stop: row.planStop, maintenance: row.planMaintenance !== null },
    commitSha: release.commitSha,
    context: row.statusContext,
    names: {
      project: application.environment.project.slug,
      environment: application.environment.name,
      application: application.name,
    },
    installationId: Number(application.installationId),
    repositoryId: Number(application.repositoryId),
  };
}
