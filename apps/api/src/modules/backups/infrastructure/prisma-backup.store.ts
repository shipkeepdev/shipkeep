import { Injectable } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';

import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import type { Backup as Row } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { BackedUpDatabase, BackupChange, BackupStore } from '../application/ports';
import { type Backup, BACKUP_STATES, backupFailure } from '../domain/backup';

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
        sizeBytes: backup.sizeBytes === null ? null : BigInt(backup.sizeBytes),
        secretEnc: new Uint8Array(secretEnc),
      },
    });
  }

  async lock(id: string): Promise<Backup | undefined> {
    await this.database.client.$queryRaw`
      SELECT id FROM backups WHERE id = ${id}::uuid FOR UPDATE`;
    const row = await this.database.client.backup.findUnique({ where: { id }, omit: OMIT });
    return row ? shown(row) : undefined;
  }

  async find(database: BackedUpDatabase, id: string): Promise<Backup | undefined> {
    const { organizationId, projectId, environmentId, databaseId } = database;
    const row = await this.database.client.backup.findFirst({
      where: { organizationId, projectId, environmentId, databaseId, id },
      omit: OMIT,
    });
    return row ? shown(row) : undefined;
  }

  async list(database: BackedUpDatabase, limit: number): Promise<Backup[]> {
    const { organizationId, projectId, environmentId, databaseId } = database;
    const rows = await this.database.client.backup.findMany({
      where: { organizationId, projectId, environmentId, databaseId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      omit: OMIT,
    });
    return rows.map(shown);
  }

  async underway(databaseId: string): Promise<boolean> {
    return (await this.database.client.backup.count({ where: { databaseId, endedAt: null } })) > 0;
  }

  async usesTarget(targetId: string): Promise<boolean> {
    return (await this.database.client.backup.count({ where: { targetId, endedAt: null } })) > 0;
  }

  async lastSize(databaseId: string): Promise<number | undefined> {
    const row = await this.database.client.backup.findFirst({
      where: { databaseId, state: 'succeeded' },
      orderBy: { endedAt: 'desc' },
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

  async change(id: string, { sizeBytes, ...change }: BackupChange, now: Date): Promise<void> {
    await this.database.client.backup.updateMany({
      where: { id },
      data: {
        ...change,
        ...(sizeBytes === undefined
          ? {}
          : { sizeBytes: sizeBytes === null ? null : BigInt(sizeBytes) }),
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

function scope(organizationId: string): string {
  return `organization:${organizationId}`;
}
function purpose(id: string): string {
  return `backup:${id}:secret`;
}

function shown({ sizeBytes, ...row }: Omit<Row, 'secretEnc'>): Backup {
  return {
    ...row,
    // The column's CHECK holds the same list.
    state: BACKUP_STATES.find((state) => state === row.state) ?? 'failed',
    failure: row.failure === null ? null : backupFailure(row.failure),
    sizeBytes: sizeBytes === null ? null : Number(sizeBytes),
  };
}
