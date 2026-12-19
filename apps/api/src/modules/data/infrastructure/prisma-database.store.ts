import { Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import {
  OBSERVED_STATES,
  type ObservedState,
  stopReason,
} from '../../deployments/domain/observations';
import { COPYING } from '../../backups/domain/backup';
import { storedReason } from '../../backups/domain/backup-schedule';
import { BACKUP_RETENTIONS } from '../../backups/domain/backup-target';
import type { DatabaseBackups, DatabaseStore, StoredDatabase } from '../application/ports';
import {
  type Database,
  DATABASE_PORT,
  DATABASE_STATES,
  type DatabasePlace,
  type DatabaseState,
  type DatabaseTarget,
  VOLUME_NAME,
} from '../domain/database';

const MAX_LISTED = 200;
const ROW = {
  allocations: {
    where: { state: 'placed' },
    include: { observation: true, node: { select: { name: true, status: true } } },
  },
} as const;
type Row = Prisma.DatabaseGetPayload<{ include: typeof ROW }>;

@Injectable()
export class PrismaDatabaseStore implements DatabaseStore {
  constructor(private readonly unitOfWork: PrismaUnitOfWork) {}

  async create(database: Database, place: DatabasePlace): Promise<void> {
    const { client } = this.unitOfWork;
    const { memoryBytes, diskBytes, ...columns } = database;
    const { organizationId, projectId, environmentId, createdAt, updatedAt } = database;
    const insertion = client.database.createMany({
      data: { ...columns, memoryBytes: BigInt(memoryBytes), diskBytes: BigInt(diskBytes) },
    });
    await insertion.catch(nameTaken);
    await client.allocation.createMany({
      data: {
        id: place.allocationId,
        organizationId,
        databaseId: database.id,
        nodeId: place.nodeId,
        replica: 0,
        container: place.container,
        port: DATABASE_PORT,
        cpuMillis: database.cpuMillis,
        memoryBytes: BigInt(memoryBytes),
        state: 'placed',
        createdAt,
        updatedAt,
      },
    });
    await client.volume.createMany({
      data: {
        id: uuidv7(),
        organizationId,
        projectId,
        environmentId,
        databaseId: database.id,
        nodeId: place.nodeId,
        name: VOLUME_NAME,
        dockerName: place.volume,
        sizeBytes: BigInt(diskBytes),
        createdAt,
        updatedAt,
      },
    });
  }

  async find(target: DatabaseTarget, id: string): Promise<StoredDatabase | undefined> {
    const { organizationId, projectId, environmentId } = target;
    return (await this.read({ organizationId, projectId, environmentId, id }, 1)).at(0);
  }

  async byId(id: string): Promise<StoredDatabase | undefined> {
    return (await this.read({ id }, 1)).at(0);
  }

  list(target: DatabaseTarget): Promise<StoredDatabase[]> {
    const { organizationId, projectId, environmentId } = target;
    return this.read({ organizationId, projectId, environmentId }, MAX_LISTED);
  }

  async lock(id: string): Promise<void> {
    await this.unitOfWork.client.$queryRaw`
      SELECT id FROM databases WHERE id = ${id}::uuid FOR UPDATE`;
  }

  async copying(id: string): Promise<boolean> {
    return (await this.backups([id])).get(id)?.underway === true;
  }

  async backups(ids: readonly string[]): Promise<Map<string, DatabaseBackups>> {
    // One look in a partial index for each, however many backups succeeded or failed.
    const rows = await this.unitOfWork.client.$queryRaw<BackupsRow[]>`
      SELECT d.id, s.cron, s.keep, s.set_at AS "setAt", s.skipped_at AS "skippedAt",
        s.skip_reason AS "skipReason",
        (SELECT t.retention FROM backup_targets t WHERE t.is_default) AS retention,
        (SELECT b.ended_at FROM backups b WHERE b.database_id = d.id AND b.state = 'succeeded'
          AND b.deleted_at IS NULL ORDER BY b.ordinal DESC LIMIT 1) AS "lastSucceededAt",
        EXISTS (SELECT 1 FROM backups b WHERE b.database_id = d.id AND b.ended_at IS NULL
          AND b.state = ANY(${[...COPYING]}::text[])) AS underway
      FROM unnest(${[...ids]}::uuid[]) AS d(id)
        LEFT JOIN backup_schedules s ON s.database_id = d.id`;
    return new Map(rows.map((row) => [row.id, backupsOf(row)]));
  }

  named(target: DatabaseTarget, names: readonly string[]): Promise<StoredDatabase[]> {
    const { organizationId, projectId, environmentId } = target;
    const name = { in: [...names] };
    return this.read({ organizationId, projectId, environmentId, name }, names.length);
  }

  async move(
    database: Parameters<DatabaseStore['move']>[0],
    to: Parameters<DatabaseStore['move']>[1],
    now: Date,
  ): Promise<boolean> {
    const moved = await this.unitOfWork.client.database.updateMany({
      where: { id: database.id, state: database.state, operation: database.operation },
      data: {
        state: to.state,
        failure: to.failure,
        image: to.image,
        previousImage: to.previousImage,
        updateFailure: to.updateFailure,
        rotationCuts: to.rotationCuts,
        rotationFailure: to.rotationFailure,
        updatedAt: now,
        ...(to.operation === undefined ? {} : { operation: to.operation, operationAt: now }),
      },
    });
    return moved.count === 1;
  }

  async volumeMade(databaseId: string, now: Date): Promise<string | undefined> {
    const { volume } = this.unitOfWork.client;
    const made = await volume.findFirst({
      where: { databaseId, detachedAt: null, madeAt: null },
      select: { id: true },
    });
    if (!made) return undefined;
    const { count } = await volume.updateMany({
      where: { id: made.id, madeAt: null },
      data: { madeAt: now, updatedAt: now },
    });
    return count ? made.id : undefined;
  }

  private async read(where: Prisma.DatabaseWhereInput, take: number): Promise<StoredDatabase[]> {
    const { client } = this.unitOfWork;
    const rows = await client.database.findMany({
      where,
      include: ROW,
      orderBy: { name: 'asc' },
      take,
    });
    const volumes = await client.volume.findMany({
      where: { databaseId: { in: rows.map((row) => row.id) }, detachedAt: null },
      select: { databaseId: true, dockerName: true, madeAt: true },
    });
    const attached = new Map(volumes.map((volume) => [volume.databaseId, volume]));
    return rows.flatMap((row) => stored(row, attached.get(row.id)));
  }
}

interface BackupsRow extends Pick<DatabaseBackups, 'lastSucceededAt' | 'underway'> {
  readonly id: string;
  readonly cron: string | null;
  readonly keep: number | null;
  readonly setAt: Date | null;
  readonly skippedAt: Date | null;
  readonly skipReason: string | null;
  readonly retention: string | null;
}
function backupsOf({ lastSucceededAt, underway, ...row }: BackupsRow): DatabaseBackups {
  const { cron, keep, setAt, skippedAt } = row;
  if (cron === null || keep === null || setAt === null)
    return { lastSucceededAt, underway, schedule: null };
  const skipReason = storedReason(row.skipReason) ?? null;
  const retention = BACKUP_RETENTIONS.find((known) => known === row.retention) ?? null;
  return {
    lastSucceededAt,
    underway,
    schedule: { cron, keep, setAt, skippedAt, skipReason, retention },
  };
}

/** Nothing while a database lacks its place: both are written with it, and go with it. */
function stored(
  row: Row,
  volume: { readonly dockerName: string; readonly madeAt: Date | null } | undefined,
): StoredDatabase[] {
  const { allocations, memoryBytes, diskBytes, ...columns } = row;
  const [allocation] = allocations as (Row['allocations'][number] | undefined)[];
  if (!allocation || volume === undefined) return [];
  const { observation, node } = allocation;
  return [
    {
      database: {
        ...columns,
        state: databaseState(row.state),
        memoryBytes: Number(memoryBytes),
        diskBytes: Number(diskBytes),
      },
      place: {
        allocationId: allocation.id,
        nodeId: allocation.nodeId,
        nodeName: node.name,
        nodeRemoved: node.status === 'removed',
        container: allocation.container,
        volume: volume.dockerName,
        volumeMade: volume.madeAt !== null,
      },
      observed: observation
        ? {
            state: observedState(observation.state),
            stopReason: stopReason(observation.stopReason ?? ''),
            observedAt: observation.observedAt,
          }
        : null,
    },
  ];
}

/** The column's CHECK holds the same list. */
function databaseState(value: string): DatabaseState {
  return DATABASE_STATES.find((state) => state === value) ?? 'failed';
}
function observedState(value: string): ObservedState {
  return OBSERVED_STATES.find((state) => state === value) ?? 'missing';
}

/** Another database's name, or an application's: the trigger refuses it the same way (ADR 0038). */
function nameTaken(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
    throw new ConflictError(
      'database_name_taken',
      'An application or a database with this name already exists in the environment.',
    );
  throw error;
}
