import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { MeasuredVolume, VolumeUsageStore } from '../application/volume-usage';

@Injectable()
export class PrismaVolumeUsageStore implements VolumeUsageStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async onNode(
    organizationId: string,
    nodeId: string,
    dockerNames: readonly string[],
  ): Promise<MeasuredVolume[]> {
    const rows = await this.database.client.volume.findMany({
      where: { organizationId, nodeId, dockerName: { in: [...dockerNames] } },
      select: {
        id: true,
        projectId: true,
        environmentId: true,
        applicationId: true,
        databaseId: true,
        name: true,
        dockerName: true,
        sizeBytes: true,
        usedBytes: true,
        measuredAt: true,
      },
      orderBy: { id: 'asc' },
    });
    return rows.map(({ sizeBytes, usedBytes, ...row }) => ({
      ...row,
      sizeBytes: Number(sizeBytes),
      usedBytes: usedBytes === null ? null : Number(usedBytes),
    }));
  }

  async record(
    organizationId: string,
    measures: readonly { readonly id: string; readonly usedBytes: number }[],
    measuredAt: Date,
  ): Promise<void> {
    // One statement for them all. `updated_at` is for what people change.
    await this.database.client.$executeRaw`
      UPDATE volumes v SET used_bytes = m.used_bytes, measured_at = ${measuredAt}
      FROM unnest(
        ${measures.map((measure) => measure.id)}::uuid[],
        ${measures.map((measure) => BigInt(measure.usedBytes))}::bigint[]
      ) AS m(id, used_bytes)
      WHERE v.organization_id = ${organizationId}::uuid AND v.id = m.id`;
  }
}
