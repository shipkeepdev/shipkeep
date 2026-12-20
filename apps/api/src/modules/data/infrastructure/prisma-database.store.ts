import { Injectable } from '@nestjs/common';
import { ConflictError, Secret } from '@shipkeep/domain';

import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { Prisma, type Volume } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import {
  OBSERVED_STATES,
  type ObservedState,
  stopReason,
} from '../../deployments/domain/observations';
import { COPYING } from '../../backups/domain/backup';
import { type BackupsRow, backupsOf } from '../../backups/domain/backups-row';
import { type Restore, storedRestore } from '../../backups/domain/restore';
import { lastTest } from '../../backups/domain/restore-test';
import type { DatabaseBackups, DatabaseStore, StoredDatabase } from '../application/ports';
import {
  type Database,
  DATABASE_STATES,
  type DatabasePlace,
  type DatabaseSize,
  type DatabaseState,
  type DatabaseTarget,
  VOLUME_NAME,
} from '../domain/database';
import { rotationProblem } from '../domain/database-rotation';
import { engineRuntime } from '../domain/engine-runtime';

const MAX_LISTED = 200;
const ROW = {
  allocations: {
    where: { state: 'placed' },
    include: { observation: true, node: { select: { name: true, status: true } } },
  },
} as const;
type Row = Prisma.DatabaseGetPayload<{ include: typeof ROW }>;
type AttachedVolume = Pick<Volume, 'dockerName' | 'usedBytes' | 'measuredAt' | 'madeAt'>;

/** What its backups come to, and its restore tests. */
interface TestedRow extends BackupsRow {
  readonly restoreTestsSince: Date | null;
  readonly testedBackupId: string | null;
  readonly lastPassedAt: Date | null;
  readonly testConclusion: string | null;
}

@Injectable()
export class PrismaDatabaseStore implements DatabaseStore {
  constructor(
    private readonly unitOfWork: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async create(database: Database, place: DatabasePlace, administrator?: Secret): Promise<void> {
    const { client } = this.unitOfWork;
    // A new database has had neither a resize nor a rotation.
    const {
      memoryBytes,
      diskBytes,
      previousSize: _size,
      createdDiskBytes: _disk,
      rotationProblem: _problem,
      ...columns
    } = database;
    const { organizationId, projectId, environmentId, createdAt, updatedAt } = database;
    const insertion = client.database.createMany({
      data: {
        ...columns,
        memoryBytes: BigInt(memoryBytes),
        diskBytes: BigInt(diskBytes),
        administratorPasswordEnc: administrator
          ? await this.encrypted(database, 'administrator', administrator)
          : null,
      },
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
        port: engineRuntime(database.engine).port,
        cpuMillis: database.cpuMillis,
        memoryBytes: BigInt(memoryBytes),
        state: 'placed',
        createdAt,
        updatedAt,
      },
    });
    await client.volume.createMany({
      data: {
        id: place.volumeId,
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

  ofEnvironments(environmentIds: readonly string[], limit: number): Promise<StoredDatabase[]> {
    return this.read({ environmentId: { in: [...environmentIds] } }, limit);
  }

  list(target: DatabaseTarget): Promise<StoredDatabase[]> {
    const { organizationId, projectId, environmentId } = target;
    return this.read({ organizationId, projectId, environmentId }, MAX_LISTED);
  }

  named(target: DatabaseTarget, names: readonly string[]): Promise<StoredDatabase[]> {
    const { organizationId, projectId, environmentId } = target;
    const name = { in: [...names] };
    return this.read({ organizationId, projectId, environmentId, name }, names.length);
  }

  async lock(id: string): Promise<void> {
    await this.unitOfWork.client.$queryRaw`
      SELECT id FROM databases WHERE id = ${id}::uuid FOR UPDATE`;
  }

  async copying(id: string): Promise<boolean> {
    return (await this.backups([id])).get(id)?.underway === true;
  }

  async lastCopy(id: string): Promise<{ underway: boolean; endedAt: Date | null }> {
    const { backup } = this.unitOfWork.client;
    const of = { databaseId: id };
    const underway = await backup.count({
      where: { ...of, endedAt: null, state: { in: [...COPYING] } },
    });
    const last = await backup.aggregate({ where: of, _max: { endedAt: true } });
    return { underway: underway > 0, endedAt: last._max.endedAt };
  }

  async backups(ids: readonly string[]): Promise<Map<string, DatabaseBackups>> {
    // One look in a partial index for each, however many backups succeeded or failed.
    const rows = await this.unitOfWork.client.$queryRaw<TestedRow[]>`
      SELECT d.id, s.cron, s.keep, s.restore_tests_since AS "restoreTestsSince",
        s.set_at AS "setAt", s.skipped_at AS "skippedAt", s.skip_reason AS "skipReason",
        (SELECT t.backup_id FROM restore_tests t WHERE t.database_id = d.id
          ORDER BY t.ordinal DESC LIMIT 1) AS "testedBackupId",
        (SELECT t.ended_at FROM restore_tests t WHERE t.database_id = d.id
          AND t.state = 'passed' ORDER BY t.ordinal DESC LIMIT 1) AS "lastPassedAt",
        (SELECT t.state FROM restore_tests t WHERE t.database_id = d.id
          AND t.state IN ('passed', 'failed') ORDER BY t.ordinal DESC LIMIT 1) AS "testConclusion",
        (SELECT t.retention FROM backup_targets t WHERE t.is_default) AS retention,
        (SELECT b.ended_at FROM backups b WHERE b.database_id = d.id AND b.state = 'succeeded'
          AND b.deleted_at IS NULL ORDER BY b.ordinal DESC LIMIT 1) AS "lastSucceededAt",
        EXISTS (SELECT 1 FROM backups b WHERE b.database_id = d.id AND b.ended_at IS NULL
          AND b.state = ANY(${[...COPYING]}::text[])) AS underway
      FROM unnest(${[...ids]}::uuid[]) AS d(id)
        LEFT JOIN backup_schedules s ON s.database_id = d.id`;
    const tested = rows.flatMap(({ testedBackupId }) => testedBackupId ?? []);
    const tests = tested.length
      ? await this.unitOfWork.client.restoreTest.findMany({
          where: { backupId: { in: tested } },
          // When the backup each was made with was asked (`lastTest`).
          include: { backup: { select: { createdAt: true } } },
        })
      : [];
    const last = new Map(tests.map((test) => [test.backupId, lastTest(test)]));
    return new Map(
      rows.map((row) => {
        const { restoreTestsSince, lastPassedAt, testConclusion, testedBackupId } = row;
        const { schedule, ...backups } = backupsOf(row);
        return [
          row.id,
          {
            ...backups,
            schedule: schedule && { ...schedule, restoreTestsSince },
            tests: {
              last: last.get(testedBackupId ?? '') ?? null,
              lastPassedAt,
              failing: testConclusion === 'failed',
            },
          },
        ];
      }),
    );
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
        ...(to.size ? sizeColumns(to.size) : {}),
        ...(to.previousSize === undefined ? {} : previousColumns(to.previousSize)),
        resizeFailure: to.resizeFailure,
        ...(to.createdDiskBytes === undefined
          ? {}
          : { createdDiskBytes: BigInt(to.createdDiskBytes) }),
        rotationCuts: to.rotationCuts,
        rotationFailure: to.rotationFailure,
        rotationProblem:
          to.rotationProblem === null ? Prisma.DbNull : (to.rotationProblem as object | undefined),
        // Of the deletion that just ended, if any.
        removalConfirmationEnc: null,
        updatedAt: now,
        ...(to.operation === undefined ? {} : { operation: to.operation, operationAt: now }),
      },
    });
    return moved.count === 1;
  }

  async reserve(databaseId: string, size: DatabaseSize, now: Date): Promise<void> {
    const { allocation, volume } = this.unitOfWork.client;
    const { diskBytes, ...limits } = sizeColumns(size);
    await allocation.updateMany({
      where: { databaseId, state: 'placed' },
      data: { ...limits, updatedAt: now },
    });
    await volume.updateMany({
      where: { databaseId, detachedAt: null },
      data: { sizeBytes: diskBytes, updatedAt: now },
    });
  }

  async administrator(database: Owned): Promise<Secret | undefined> {
    const row = await this.unitOfWork.client.database.findFirst({
      where: { id: database.id },
      select: { administratorPasswordEnc: true },
    });
    return this.decrypted(database, 'administrator', row?.administratorPasswordEnc);
  }

  async keepConfirmation(database: Database, token: Secret): Promise<void> {
    const removalConfirmationEnc = await this.encrypted(database, 'deletion', token);
    await this.unitOfWork.client.database.updateMany({
      where: { id: database.id, state: 'deleting' },
      data: { removalConfirmationEnc },
    });
  }

  async confirmation(database: Database): Promise<Secret | undefined> {
    const row = await this.unitOfWork.client.database.findFirst({
      where: { id: database.id },
      select: { removalConfirmationEnc: true },
    });
    return this.decrypted(database, 'deletion', row?.removalConfirmationEnc);
  }

  private async encrypted(
    database: Owned,
    what: Purpose,
    value: Secret,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const bytes = Buffer.from(value.expose(), 'utf8');
    return new Uint8Array(
      await this.envelope.encryptFor(scope(database), purpose(database, what), bytes),
    );
  }

  private async decrypted(
    database: Owned,
    what: Purpose,
    value: Uint8Array | null | undefined,
  ): Promise<Secret | undefined> {
    if (!value) return undefined;
    const bytes = Buffer.from(value);
    const text = await this.envelope.decryptFor(scope(database), purpose(database, what), bytes);
    return new Secret(text.toString('utf8'));
  }

  async delete(id: string, now: Date): Promise<void> {
    const { volume, database } = this.unitOfWork.client;
    const ran = await volume.findMany({
      where: { databaseId: id, detachedAt: null },
      select: { id: true },
    });
    const where = { id: { in: ran.map((one) => one.id) } };
    // The row of a volume in use never goes (policy volumes_delete_detached).
    await volume.updateMany({ where, data: { detachedAt: now, updatedAt: now } });
    await volume.deleteMany({ where });
    await database.deleteMany({ where: { id } });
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

  async replaceVolume(
    { id: databaseId }: Parameters<DatabaseStore['replaceVolume']>[0],
    aside: string,
    { id, dockerName }: Parameters<DatabaseStore['replaceVolume']>[2],
    now: Date,
  ): Promise<void> {
    const { volume } = this.unitOfWork.client;
    const current = await volume.findFirstOrThrow({ where: { databaseId, detachedAt: null } });
    await volume.updateMany({
      where: { id: current.id },
      data: { name: aside, detachedAt: now, updatedAt: now },
    });
    const { organizationId, projectId, environmentId, nodeId, name, sizeBytes } = current;
    const place = { organizationId, projectId, environmentId, databaseId, nodeId };
    await volume.createMany({
      data: { id, ...place, name, dockerName, sizeBytes, createdAt: now, updatedAt: now },
    });
  }

  /** Where what a restore replaced may still run: any other container on its way out serves nobody. */
  private async formerServers(
    ids: readonly string[],
  ): Promise<Map<string, StoredDatabase['formerServers'][number][]>> {
    const rows = await this.unitOfWork.client.$queryRaw<
      { databaseId: string; id: string; name: string }[]
    >`
      SELECT a.database_id AS "databaseId", n.id, n.name FROM allocations a
        JOIN nodes n ON n.id = a.node_id
      WHERE a.database_id = ANY(${[...ids]}::uuid[]) AND a.state = 'leaving'
        AND EXISTS (SELECT 1 FROM restores r
          WHERE r.previous_allocation_id = a.id AND NOT r.previous_stopped)
      ORDER BY a.created_at`;
    const servers = new Map<string, { id: string; name: string }[]>();
    for (const { databaseId, ...server } of rows)
      servers.set(databaseId, [...(servers.get(databaseId) ?? []), server]);
    return servers;
  }

  /** The last restore of each of these databases. */
  private async restores(ids: readonly string[]): Promise<Map<string, Restore>> {
    const { client } = this.unitOfWork;
    if (!ids.length) return new Map();
    const last = await client.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT ON (database_id) id FROM restores WHERE database_id = ANY(${[...ids]}::uuid[])
      ORDER BY database_id, ordinal DESC`;
    if (!last.length) return new Map();
    const rows = await client.restore.findMany({ where: { id: { in: last.map(({ id }) => id) } } });
    return new Map(
      rows.flatMap((row) => (row.databaseId ? [[row.databaseId, storedRestore(row)]] : [])),
    );
  }

  private async read(where: Prisma.DatabaseWhereInput, take: number): Promise<StoredDatabase[]> {
    const { client } = this.unitOfWork;
    const rows = await client.database.findMany({
      where,
      include: ROW,
      // Two environments may each have one of the same name.
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take,
    });
    const volumes = await client.volume.findMany({
      where: { databaseId: { in: rows.map((row) => row.id) }, detachedAt: null },
      select: {
        id: true,
        databaseId: true,
        dockerName: true,
        usedBytes: true,
        measuredAt: true,
        madeAt: true,
      },
    });
    const attached = new Map(volumes.map((volume) => [volume.databaseId, volume]));
    const ids = rows.map((row) => row.id);
    const restores = await this.restores(ids);
    const former = await this.formerServers(ids);
    return rows.flatMap((row) => {
      const formerServers = former.get(row.id) ?? [];
      return stored(row, attached.get(row.id), restores.get(row.id) ?? null, formerServers);
    });
  }
}

function sizeColumns({ cpuMillis, memoryBytes, diskBytes }: DatabaseSize) {
  return { cpuMillis, memoryBytes: BigInt(memoryBytes), diskBytes: BigInt(diskBytes) };
}
function previousColumns(size: DatabaseSize | null) {
  const columns = size && sizeColumns(size);
  return {
    previousCpuMillis: columns?.cpuMillis ?? null,
    previousMemoryBytes: columns?.memoryBytes ?? null,
    previousDiskBytes: columns?.diskBytes ?? null,
  };
}

/** What is kept encrypted with a database: each value opens for its own use and its own row alone. */
type Owned = Pick<Database, 'id' | 'environmentId'>;
type Purpose = 'administrator' | 'deletion';
function scope({ environmentId }: Owned): string {
  return `environment:${environmentId}`;
}
function purpose({ id }: Owned, what: Purpose): string {
  return `database-${what}:${id}`;
}

/** Nothing while a database lacks its place: both are written with it, and go with it. */
function stored(
  row: Row,
  volume: (AttachedVolume & Pick<Volume, 'id'>) | undefined,
  restore: Restore | null,
  formerServers: StoredDatabase['formerServers'],
): StoredDatabase[] {
  const {
    allocations,
    memoryBytes,
    diskBytes,
    // Neither leaves this store but by the method that is named for it.
    removalConfirmationEnc: _confirmation,
    administratorPasswordEnc: _administrator,
    previousCpuMillis,
    previousMemoryBytes,
    previousDiskBytes,
    createdDiskBytes,
    ...columns
  } = row;
  const [allocation] = allocations as (Row['allocations'][number] | undefined)[];
  if (!allocation || volume === undefined) return [];
  const { observation, node } = allocation;
  return [
    {
      database: {
        ...columns,
        state: databaseState(row.state),
        rotationProblem: rotationProblem(row.rotationProblem),
        memoryBytes: Number(memoryBytes),
        diskBytes: Number(diskBytes),
        createdDiskBytes: createdDiskBytes === null ? null : Number(createdDiskBytes),
        // The table sets the three together.
        previousSize:
          previousCpuMillis === null
            ? null
            : {
                cpuMillis: previousCpuMillis,
                memoryBytes: Number(previousMemoryBytes),
                diskBytes: Number(previousDiskBytes),
              },
      },
      place: {
        allocationId: allocation.id,
        nodeId: allocation.nodeId,
        nodeName: node.name,
        nodeRemoved: node.status === 'removed',
        container: allocation.container,
        volumeId: volume.id,
        volume: volume.dockerName,
        volumeMade: volume.madeAt !== null,
      },
      volume: {
        usedBytes: volume.usedBytes === null ? null : Number(volume.usedBytes),
        measuredAt: volume.measuredAt,
      },
      observed: observation
        ? {
            state: observedState(observation.state),
            stopReason: stopReason(observation.stopReason ?? ''),
            observedAt: observation.observedAt,
          }
        : null,
      restore,
      formerServers,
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
