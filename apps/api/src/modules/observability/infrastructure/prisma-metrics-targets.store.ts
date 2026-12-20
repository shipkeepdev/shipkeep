import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { EnvironmentTarget, MetricsTargets } from '../application/ports';
import type { ActionOutput, ActionTarget } from '../domain/logs';
import type { ContainerTarget, HostTarget } from '../domain/metrics';

/** A deployment's step key, as the pipeline names its actions: `d:<deployment>:<step>`. */
const DEPLOYMENT_KEY = /^d:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/;

/** The actions whose output the control plane keeps, by their kind, and what that output is. */
const OUTPUTS: ReadonlyMap<string, ActionOutput> = new Map([
  ['buildImage', 'build'],
  ['runReleaseTask', 'release'],
]);

@Injectable()
export class PrismaMetricsTargets implements MetricsTargets {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async onNode(
    organizationId: string,
    nodeId: string,
    containers: readonly string[],
    hosts: readonly string[],
  ): Promise<{ containers: ContainerTarget[]; hosts: HostTarget[] }> {
    const placed = await this.database.client.allocation.findMany({
      where: { organizationId, nodeId, state: 'placed', container: { in: [...containers] } },
      select: {
        container: true,
        replica: true,
        application: { select: { id: true, projectId: true, environmentId: true } },
        database: { select: { id: true, projectId: true, environmentId: true } },
      },
    });
    // A domain counts only when its application is placed on this node: a node never reports
    // traffic for a workload of another node (ADR 0024).
    const domains = hosts.length
      ? await this.database.client.domain.findMany({
          where: {
            organizationId,
            hostname: { in: [...hosts] },
            application: { allocations: { some: { organizationId, nodeId, state: 'placed' } } },
          },
          select: {
            hostname: true,
            applicationId: true,
            application: { select: { projectId: true, environmentId: true } },
          },
        })
      : [];
    return {
      containers: placed.flatMap(({ application, database, container, replica }) => {
        const owner = application ?? database;
        if (!owner) return [];
        const { id, projectId, environmentId } = owner;
        return [
          {
            container,
            replica,
            projectId,
            environmentId,
            ...(application ? { applicationId: id } : { databaseId: id }),
          },
        ];
      }),
      hosts: domains.map((row) => ({
        hostname: row.hostname,
        applicationId: row.applicationId,
        projectId: row.application.projectId,
        environmentId: row.application.environmentId,
      })),
    };
  }

  async actionsOnNode(
    organizationId: string,
    nodeId: string,
    actionIds: readonly string[],
  ): Promise<ActionTarget[]> {
    const actions = await this.database.client.agentAction.findMany({
      where: {
        organizationId,
        nodeId,
        kind: { in: [...OUTPUTS.keys()] },
        id: { in: [...actionIds] },
      },
      select: { id: true, kind: true, idempotencyKey: true },
    });
    const deploymentOf = new Map<string, { deploymentId: string; output: ActionOutput }>();
    for (const action of actions) {
      const deploymentId = DEPLOYMENT_KEY.exec(action.idempotencyKey)?.[1];
      const output = OUTPUTS.get(action.kind);
      if (deploymentId && output) deploymentOf.set(action.id, { deploymentId, output });
    }
    if (deploymentOf.size === 0) return [];
    const deployments = await this.database.client.deployment.findMany({
      where: {
        organizationId,
        id: { in: [...new Set([...deploymentOf.values()].map((action) => action.deploymentId))] },
      },
      select: {
        id: true,
        applicationId: true,
        application: { select: { projectId: true, environmentId: true } },
      },
    });
    const byId = new Map(deployments.map((deployment) => [deployment.id, deployment]));
    return [...deploymentOf].flatMap(([actionId, { deploymentId, output }]) => {
      const deployment = byId.get(deploymentId);
      return deployment
        ? [
            {
              actionId,
              output,
              deploymentId,
              applicationId: deployment.applicationId,
              projectId: deployment.application.projectId,
              environmentId: deployment.application.environmentId,
            },
          ]
        : [];
    });
  }

  async deploymentStart(applicationId: string, deploymentId: string): Promise<Date | undefined> {
    const row = await this.database.client.deployment.findFirst({
      where: { id: deploymentId, applicationId },
      select: { startedAt: true },
    });
    return row?.startedAt;
  }

  async databaseExists(target: EnvironmentTarget, databaseId: string): Promise<boolean> {
    const { organizationId, projectId, environmentId } = target;
    const database = await this.database.client.database.findFirst({
      where: { organizationId, projectId, environmentId, id: databaseId },
      select: { id: true },
    });
    return database !== null;
  }

  async nodeExists(organizationId: string, nodeId: string): Promise<boolean> {
    const node = await this.database.client.node.findFirst({
      where: { organizationId, id: nodeId },
      select: { id: true },
    });
    return node !== null;
  }

  environments(
    organizationId: string,
    limit: number,
    after?: string,
  ): Promise<readonly { readonly id: string; readonly projectId: string }[]> {
    return this.database.client.environment.findMany({
      where: { organizationId, ...(after ? { id: { gt: after } } : {}) },
      select: { id: true, projectId: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
  }
}
