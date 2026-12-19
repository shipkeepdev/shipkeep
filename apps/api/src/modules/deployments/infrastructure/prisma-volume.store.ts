import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { NewVolume, VolumeStore } from '../application/ports';
import type { StoredVolume } from '../domain/volumes';

@Injectable()
export class PrismaVolumeStore implements VolumeStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async ofApplication(applicationId: string): Promise<StoredVolume[]> {
    const rows = await this.database.client.volume.findMany({
      where: { applicationId },
      orderBy: { name: 'asc' },
      include: { node: { select: { name: true, status: true } } },
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      dockerName: row.dockerName,
      sizeBytes: Number(row.sizeBytes),
      usedBytes: row.usedBytes === null ? null : Number(row.usedBytes),
      measuredAt: row.measuredAt,
      nodeId: row.nodeId,
      serverName: row.node.name,
      serverRemoved: row.node.status === 'removed',
      detachedAt: row.detachedAt,
      madeAt: row.madeAt,
    }));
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
