import { Injectable } from '@nestjs/common';

import type { Volume } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { NewVolume, VolumeFilter, VolumeStore } from '../application/ports';
import { fullest, type OwnedVolume, type StoredVolume } from '../domain/volumes';

/** What a stored volume says, and the server it is on. */
const ON_SERVER = { node: { select: { name: true, status: true } } } as const;

@Injectable()
export class PrismaVolumeStore implements VolumeStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async ofApplication(applicationId: string): Promise<StoredVolume[]> {
    const rows = await this.database.client.volume.findMany({
      where: { applicationId },
      orderBy: { name: 'asc' },
      include: ON_SERVER,
    });
    return rows.map(storedVolume);
  }

  async ofOrganization(
    organizationId: string,
    { nodeId, usage }: VolumeFilter,
    limit: number,
  ): Promise<OwnedVolume[]> {
    const { client } = this.database;
    const sizes = await client.volume.findMany({
      where: {
        organizationId,
        nodeId,
        ...(usage ? { usedBytes: { not: null }, node: { status: { not: 'removed' } } } : {}),
      },
      select: { id: true, name: true, sizeBytes: true, usedBytes: true, detachedAt: true },
    });
    // The level is the domain's to tell, so it is not told again in SQL: one short row per volume
    // is read, as each placement does, and the rest of them for those that are listed.
    const ids = fullest(sizes.map(measured), usage)
      .slice(0, limit)
      .map((volume) => volume.id);
    const rows = await client.volume.findMany({
      where: { id: { in: ids } },
      include: {
        ...ON_SERVER,
        environment: {
          select: { id: true, name: true, project: { select: { id: true, name: true } } },
        },
      },
    });
    const applications = await client.application.findMany({
      where: { id: { in: rows.flatMap((row) => row.applicationId ?? []) } },
      select: { id: true, name: true },
    });
    const databases = await client.database.findMany({
      where: { id: { in: rows.flatMap((row) => row.databaseId ?? []) } },
      select: { id: true, name: true },
    });
    return ids.flatMap((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) return [];
      const { project, ...environment } = row.environment;
      const application = applications.find(({ id }) => id === row.applicationId) ?? null;
      const database = databases.find(({ id }) => id === row.databaseId) ?? null;
      return [{ ...storedVolume(row), application, database, project, environment }];
    });
  }

  async create(
    application: Parameters<VolumeStore['create']>[0],
    volumes: readonly NewVolume[],
    now: Date,
  ): Promise<void> {
    const { organizationId, projectId, environmentId, id: applicationId } = application;
    await this.database.client.volume.createMany({
      data: volumes.map(({ sizeBytes, ...volume }) => ({
        ...volume,
        organizationId,
        projectId,
        environmentId,
        applicationId,
        sizeBytes: BigInt(sizeBytes),
        createdAt: now,
        updatedAt: now,
      })),
    });
  }

  async attach(ids: readonly string[], now: Date): Promise<void> {
    await this.mark(ids, { detachedAt: null }, now);
  }

  async resize(id: string, sizeBytes: number, now: Date): Promise<void> {
    await this.database.client.volume.updateMany({
      where: { id },
      data: { sizeBytes: BigInt(sizeBytes), updatedAt: now },
    });
  }

  async detach(ids: readonly string[], now: Date): Promise<void> {
    await this.mark(ids, { detachedAt: now }, now);
  }

  async made(ids: readonly string[], now: Date): Promise<void> {
    await this.mark(ids, { madeAt: now }, now);
  }

  private async mark(
    ids: readonly string[],
    data: { detachedAt: Date | null } | { madeAt: Date },
    now: Date,
  ): Promise<void> {
    await this.database.client.volume.updateMany({
      where: { id: { in: [...ids] } },
      data: { ...data, updatedAt: now },
    });
  }
}

/** A row with its sizes as numbers: the configuration and the agent's reports bound both. */
function measured<T extends { readonly sizeBytes: bigint; readonly usedBytes: bigint | null }>(
  row: T,
): Omit<T, 'sizeBytes' | 'usedBytes'> & { sizeBytes: number; usedBytes: number | null } {
  return {
    ...row,
    sizeBytes: Number(row.sizeBytes),
    usedBytes: row.usedBytes === null ? null : Number(row.usedBytes),
  };
}

function storedVolume(
  row: Volume & { readonly node: { readonly name: string; readonly status: string } },
): StoredVolume {
  const { id, name, dockerName, sizeBytes, usedBytes, measuredAt, nodeId, detachedAt, madeAt } =
    measured(row);
  return {
    id,
    name,
    dockerName,
    sizeBytes,
    usedBytes,
    measuredAt,
    nodeId,
    serverName: row.node.name,
    serverRemoved: row.node.status === 'removed',
    detachedAt,
    madeAt,
  };
}
