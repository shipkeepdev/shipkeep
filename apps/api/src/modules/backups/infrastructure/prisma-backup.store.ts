import { Injectable } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';

import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import type { Backup as Row, Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type {
  BackupChange,
  BackupOwner,
  BackupPlace,
  BackupScope,
  BackupStore,
} from '../application/ports';
import {
  type Backup,
  BACKUP_STATES,
  backupFailure,
  type BackupSubject,
  ofDatabase,
  ofVolume,
} from '../domain/backup';

/** A read of a backup never takes its random bytes: only `secret` does. */
const OMIT = { secretEnc: true } as const;

/**
 * The random bytes of a backup's first line are encrypted with the organization's data key and
 * bound to the backup (SPEC 9), so those of another one do not decrypt in its place.
 */
@Injectable()
export class PrismaBackupStore implements BackupStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async insert(backup: Backup, secret: Secret): Promise<void> {
    const secretEnc = await this.envelope.encryptFor(
      scope(backup.organizationId),
      purpose(backup.id),
      Buffer.from(secret.expose(), 'hex'),
    );
    await this.database.client.backup.createMany({
      data: {
        ...backup,
        memoryBytes: backup.memoryBytes === null ? null : BigInt(backup.memoryBytes),
        diskBytes: BigInt(backup.diskBytes),
        sizeBytes: big(backup.sizeBytes),
        tables: big(backup.tables),
        secretEnc: new Uint8Array(secretEnc),
      },
    });
  }

  async lock(id: string): Promise<Backup | undefined> {
    await this.database.client.$queryRaw`
      SELECT id FROM backups WHERE id = ${id}::uuid FOR UPDATE`;
    return this.byId(id);
  }

  async byId(id: string): Promise<Backup | undefined> {
    const row = await this.database.client.backup.findUnique({ where: { id }, omit: OMIT });
    return row ? shown(row) : undefined;
  }

  async find(place: Parameters<BackupStore['find']>[0], id: string): Promise<Backup | undefined> {
    const row = await this.database.client.backup.findFirst({
      where: { ...within(place), id },
      omit: OMIT,
    });
    return row ? shown(row) : undefined;
  }

  async list({ subject, deleted, ...scope }: BackupPlace, limit: number): Promise<Backup[]> {
    const rows = await this.database.client.backup.findMany({
      where: {
        ...within(scope),
        ...(subject === undefined ? {} : { subject }),
        // A backup never had the id of the other kind.
        ...(deleted ? { databaseId: null, volumeId: null } : {}),
      },
      orderBy: { ordinal: 'desc' },
      take: limit,
      omit: OMIT,
    });
    return rows.map(shown);
  }

  async beyond(scheduleId: string, keep: number, limit: number): Promise<Backup[]> {
    const { client } = this.database;
    const good = { scheduleId, state: 'succeeded', deletedAt: null };
    const kept = await client.backup.findMany({
      where: good,
      orderBy: { ordinal: 'desc' },
      select: { ordinal: true },
      skip: keep - 1,
      take: 1,
    });
    const [oldest] = kept as (typeof kept)[number][] | [undefined];
    if (!oldest) return [];
    const targets = await client.backupTarget.findMany({
      where: { retention: 'shipkeep' },
      select: { id: true },
    });
    const rows = await client.backup.findMany({
      where: {
        ...good,
        ordinal: { lt: oldest.ordinal },
        targetId: { in: targets.map(({ id }) => id) },
      },
      orderBy: { ordinal: 'asc' },
      take: limit,
      omit: OMIT,
    });
    return rows.map(shown);
  }

  async underway(owner: BackupOwner): Promise<boolean> {
    return (await this.database.client.backup.count({ where: { ...owner, endedAt: null } })) > 0;
  }

  async usesTarget(targetId: string): Promise<boolean> {
    const restored = { restores: { some: { endedAt: null } } };
    const where = { targetId, OR: [{ endedAt: null }, restored, { test: { endedAt: null } }] };
    return (await this.database.client.backup.count({ where })) > 0;
  }

  async lastSize(owner: BackupOwner): Promise<number | undefined> {
    const row = await this.database.client.backup.findFirst({
      where: { ...owner, state: 'succeeded', deletedAt: null },
      orderBy: { ordinal: 'desc' },
      select: { sizeBytes: true },
    });
    return row?.sizeBytes ? Number(row.sizeBytes) : undefined;
  }

  async byAction(actionId: string): Promise<Backup | undefined> {
    const row = await this.database.client.backup.findFirst({
      where: { actionId, state: 'copying' },
      omit: OMIT,
    });
    return row ? shown(row) : undefined;
  }

  async change(
    id: string,
    { sizeBytes, tables, ...change }: BackupChange,
    now: Date,
  ): Promise<void> {
    await this.database.client.backup.updateMany({
      where: { id },
      data: {
        ...change,
        ...(sizeBytes === undefined ? {} : { sizeBytes: big(sizeBytes) }),
        ...(tables === undefined ? {} : { tables: big(tables) }),
        updatedAt: now,
      },
    });
  }

  async secret({ id, organizationId }: Pick<Backup, 'id' | 'organizationId'>): Promise<Secret> {
    const { secretEnc } = await this.database.client.backup.findUniqueOrThrow({
      where: { id },
      select: { secretEnc: true },
    });
    const bytes = await this.envelope.decryptFor(
      scope(organizationId),
      purpose(id),
      Buffer.from(secretEnc),
    );
    return new Secret(bytes.toString('hex'));
  }
}

const big = (count: number | null) => (count === null ? null : BigInt(count));
function scope(organizationId: string): string {
  return `organization:${organizationId}`;
}
function purpose(id: string): string {
  return `backup:${id}:secret`;
}

/** The backups of an organization, an environment, a database or a volume, that nobody removed. */
function within(scope: BackupScope): Prisma.BackupWhereInput {
  const { organizationId, projectId, environmentId, databaseId, volumeId } = scope;
  return {
    organizationId,
    deletedAt: null,
    ...(projectId === undefined ? {} : { projectId }),
    ...(environmentId === undefined ? {} : { environmentId }),
    ...(databaseId === undefined ? {} : { databaseId }),
    ...(volumeId === undefined ? {} : { volumeId }),
  };
}

function shown({ sizeBytes, tables, ordinal: _order, ...row }: Omit<Row, 'secretEnc'>): Backup {
  return {
    ...row,
    ...subject(row),
    // The column's CHECK holds the same list.
    state: BACKUP_STATES.find((state) => state === row.state) ?? 'failed',
    failure: row.failure === null ? null : backupFailure(row.failure),
    diskBytes: Number(row.diskBytes),
    sizeBytes: sizeBytes === null ? null : Number(sizeBytes),
    tables: tables === null ? null : Number(tables),
  };
}

/** The table's CHECK keeps the columns of the one kind set, and those of the other empty. */
function subject(
  row: Pick<
    Row,
    | 'databaseId'
    | 'databaseName'
    | 'engine'
    | 'major'
    | 'cpuMillis'
    | 'memoryBytes'
    | 'applicationId'
    | 'applicationName'
    | 'volumeId'
    | 'volumeName'
    | 'pause'
  >,
): BackupSubject {
  const { databaseId, databaseName, engine, major, cpuMillis } = row;
  const memoryBytes = Number(row.memoryBytes);
  const { applicationId, applicationName, volumeId, volumeName, pause } = row;
  return databaseName !== null && engine !== null && major !== null && cpuMillis !== null
    ? ofDatabase({ databaseId, databaseName, engine, major, cpuMillis, memoryBytes })
    : ofVolume({ applicationId, applicationName, volumeId, volumeName: volumeName ?? '', pause });
}
