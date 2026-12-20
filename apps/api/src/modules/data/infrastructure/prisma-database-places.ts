import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { LeftBehind } from '../../deployments/domain/databases';
import type { DatabasePlaces, LeavingContainer } from '../application/ports';
import { type Database, type DatabasePlace, VOLUME_NAME } from '../domain/database';
import { engineRuntime } from '../domain/engine-runtime';

/** Where the containers and the volumes of a database are, beside the place it is served from. */
@Injectable()
export class PrismaDatabasePlaces implements DatabasePlaces {
  constructor(private readonly unitOfWork: PrismaUnitOfWork) {}

  async beside(
    database: Database,
    place: DatabasePlace,
    volumeName: string,
    now: Date,
  ): Promise<void> {
    const { allocation, volume } = this.unitOfWork.client;
    const { id: databaseId, organizationId, projectId, environmentId } = database;
    const { nodeId } = place;
    const at = { createdAt: now, updatedAt: now };
    await allocation.createMany({
      data: {
        id: place.allocationId,
        organizationId,
        databaseId,
        nodeId,
        replica: 0,
        container: place.container,
        port: engineRuntime(database.engine).port,
        cpuMillis: database.cpuMillis,
        memoryBytes: BigInt(database.memoryBytes),
        state: 'beside',
        ...at,
      },
    });
    await volume.createMany({
      data: {
        id: place.volumeId,
        organizationId,
        projectId,
        environmentId,
        databaseId,
        nodeId,
        name: volumeName,
        dockerName: place.volume,
        sizeBytes: BigInt(database.diskBytes),
        // Nothing serves from it yet: the one that does is attached.
        detachedAt: now,
        ...at,
      },
    });
  }

  async find(allocationId: string, volumeId: string): Promise<DatabasePlace | undefined> {
    const { client } = this.unitOfWork;
    const allocation = await client.allocation.findUnique({
      where: { id: allocationId },
      include: { node: { select: { name: true, status: true } } },
    });
    const volume = await client.volume.findUnique({ where: { id: volumeId } });
    if (!allocation || !volume) return undefined;
    return {
      allocationId,
      nodeId: allocation.nodeId,
      nodeName: allocation.node.name,
      nodeRemoved: allocation.node.status === 'removed',
      container: allocation.container,
      volumeId,
      volume: volume.dockerName,
      volumeMade: volume.madeAt !== null,
    };
  }

  async swap(
    { id: databaseId }: Database,
    from: DatabasePlace,
    to: DatabasePlace,
    aside: string,
    now: Date,
  ): Promise<void> {
    const { allocation, volume } = this.unitOfWork.client;
    const at = { updatedAt: now };
    // One placed container and one attached volume each, which partial unique indexes hold.
    await allocation.updateMany({
      where: { id: from.allocationId, databaseId, state: 'placed' },
      data: { state: 'beside', ...at },
    });
    await allocation.updateMany({
      where: { id: to.allocationId, databaseId, state: 'beside' },
      data: { state: 'placed', ...at },
    });
    await volume.updateMany({
      where: { id: from.volumeId, databaseId },
      data: { name: aside, detachedAt: now, ...at },
    });
    await volume.updateMany({
      where: { id: to.volumeId, databaseId },
      data: { name: VOLUME_NAME, detachedAt: null, ...at },
    });
  }

  async volumeMade(volumeId: string, now: Date): Promise<boolean> {
    const { count } = await this.unitOfWork.client.volume.updateMany({
      where: { id: volumeId, madeAt: null },
      data: { madeAt: now, updatedAt: now },
    });
    return count === 1;
  }

  async leave(allocationId: string, now: Date): Promise<void> {
    await this.unitOfWork.client.allocation.updateMany({
      where: { id: allocationId, state: 'beside' },
      data: { state: 'leaving', updatedAt: now },
    });
  }

  async leaving(databaseId: string): Promise<LeavingContainer[]> {
    const rows = await this.unitOfWork.client.allocation.findMany({
      where: { databaseId, state: 'leaving' },
      include: { node: { select: { name: true, status: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(({ id, nodeId, container, node }) => ({
      allocationId: id,
      nodeId,
      nodeName: node.name,
      nodeRemoved: node.status === 'removed',
      container,
    }));
  }

  async left(allocationId: string, now: Date): Promise<void> {
    await this.unitOfWork.client.allocation.updateMany({
      where: { id: allocationId, state: 'leaving' },
      data: { state: 'stopped', updatedAt: now },
    });
  }

  async waitingFor(nodeId: string): Promise<string[]> {
    const away: readonly Pick<LeftBehind, 'reason'>[] = [{ reason: 'server_away' }];
    const rows = await this.unitOfWork.client.$queryRaw<{ id: string }[]>`
      SELECT a.database_id AS id FROM allocations a
      WHERE a.node_id = ${nodeId}::uuid AND a.state = 'leaving' AND a.database_id IS NOT NULL
      UNION
      SELECT r.database_id FROM restores r
      WHERE r.state = 'incomplete' AND r.applications @> ${JSON.stringify(away)}::jsonb
        AND NOT EXISTS (SELECT 1 FROM restores later
          WHERE later.database_id = r.database_id AND later.ordinal > r.ordinal)`;
    return rows.map(({ id }) => id);
  }
}
