import { Injectable } from '@nestjs/common';
import {
  ConflictError,
  environmentSettings,
  NotFoundError,
  projectSettings,
  type EnvironmentSettings,
  type ProjectSettings,
} from '@shipkeep/domain';

import { Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { PRIVATE_ADDRESSES_LOCK } from '../../../platform/prisma/private-addresses-lock';
import type {
  EnvironmentRecord,
  EnvironmentTarget,
  ProjectRecord,
  ProjectTarget,
  ResourceStore,
} from '../application/resource-store';

@Injectable()
export class PrismaResourceStore implements ResourceStore {
  constructor(private readonly database: PrismaUnitOfWork) {}
  transaction<T>(organizationId: string, operation: () => Promise<T>): Promise<T> {
    return this.database.runTenant(organizationId, operation);
  }
  async createProject(record: ProjectRecord): Promise<ProjectRecord> {
    const result = await this.database.client.project.createMany({
      data: record,
      skipDuplicates: true,
    });
    if (result.count !== 1) throw conflict('project');
    return record;
  }
  async updateProject(
    target: ProjectTarget,
    settings: ProjectSettings,
    now: Date,
  ): Promise<ProjectRecord> {
    return translateConflict('project', async () => {
      // The lock first: the name read below is the one this update replaces.
      await this.lockZones(target.organizationId);
      const current = await this.database.client.project.findFirst({
        where: { id: target.projectId, organizationId: target.organizationId },
        select: { slug: true },
      });
      if (current && current.slug !== settings.slug)
        await this.keepZones(target.organizationId, { projectId: target.projectId });
      const rows = await this.database.client.project.updateManyAndReturn({
        where: { id: target.projectId, organizationId: target.organizationId },
        data: { ...settings, updatedAt: now },
      });
      const row = rows.at(0);
      if (!row) throw new NotFoundError('resource');
      return { ...row, ...projectSettings(row) };
    });
  }
  async createEnvironment(record: EnvironmentRecord): Promise<EnvironmentRecord> {
    const result = await this.database.client.environment.createMany({
      data: record,
      skipDuplicates: true,
    });
    if (result.count !== 1) throw conflict('environment');
    return record;
  }
  /**
   * Takes the lock that gives /27s (ADR 0034) until the transaction ends, before a name that makes
   * a DNS zone is read and changed: no /27 is given meanwhile, and no other update changes the
   * name between the read and the write.
   */
  private async lockZones(organizationId: string): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${PRIVATE_ADDRESSES_LOCK}::int, hashtext(${organizationId}))`;
  }
  /**
   * Refuses a change of a name that makes a DNS zone, the environment's or its project's slug,
   * while an environment it covers holds a /27 on a server: its containers there resolve their
   * siblings in that zone, which the servers would stop serving. Or while it holds a database,
   * which keeps its address for its whole life (ADR 0038). Runs under lockZones, which what creates
   * a database takes too.
   */
  private async keepZones(
    organizationId: string,
    scope: { environmentId: string } | { projectId: string },
  ): Promise<void> {
    const { client } = this.database;
    if ((await client.database.count({ where: { organizationId, ...scope } })) > 0)
      throw new ConflictError(
        'name_in_private_network',
        'This name is part of the address of a database, <database>.<environment>.<project>.internal, which its applications connect to and which never changes.',
      );
    const held = await client.environmentSubnet.count({
      where: { organizationId, releasedVersion: null, ...scope },
    });
    if (held > 0)
      throw new ConflictError(
        'name_in_private_network',
        "This name is part of the DNS zone of an environment whose containers run on a private network: they find each other as <application>.<environment>.<project>.internal, and would stop finding each other until each is deployed again. Stop the environment's applications to rename it, then deploy them again.",
      );
  }
  async findEnvironment(target: EnvironmentTarget): Promise<EnvironmentRecord | undefined> {
    const row = await this.database.client.environment.findFirst({
      where: {
        id: target.environmentId,
        organizationId: target.organizationId,
        projectId: target.projectId,
      },
    });
    return row ? { ...row, ...environmentSettings(row) } : undefined;
  }
  async updateEnvironment(
    target: EnvironmentTarget,
    settings: EnvironmentSettings,
    now: Date,
  ): Promise<EnvironmentRecord> {
    return translateConflict('environment', async () => {
      // The lock first: the name read below is the one this update replaces.
      await this.lockZones(target.organizationId);
      const current = await this.database.client.environment.findFirst({
        where: {
          id: target.environmentId,
          organizationId: target.organizationId,
          projectId: target.projectId,
        },
        select: { name: true },
      });
      if (current && current.name !== settings.name)
        await this.keepZones(target.organizationId, { environmentId: target.environmentId });
      const rows = await this.database.client.environment.updateManyAndReturn({
        where: {
          id: target.environmentId,
          organizationId: target.organizationId,
          projectId: target.projectId,
        },
        data: { ...settings, updatedAt: now },
      });
      const row = rows.at(0);
      if (!row) throw new NotFoundError('resource');
      return { ...row, ...environmentSettings(row) };
    });
  }
}
async function translateConflict<T>(
  kind: 'project' | 'environment',
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
      throw conflict(kind);
    throw error;
  }
}
function conflict(kind: 'project' | 'environment'): ConflictError {
  return new ConflictError(
    `${kind}_name_unavailable`,
    'Resource name is unavailable in this scope.',
  );
}
