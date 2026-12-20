import { Injectable } from '@nestjs/common';

import type { AgentAction, Volume } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { COPYING } from '../../backups/domain/backup';
import { type BackupStanding, type BackupsRow, backupsOf } from '../../backups/domain/backups-row';
import type { AgentActionState } from '../../fleet/domain/agent-action';
import type { NodeStatus } from '../../fleet/domain/node';
import type {
  NewVolume,
  RemovableVolume,
  VolumeBackups,
  VolumeFilter,
  VolumeStore,
} from '../application/ports';
import {
  fullest,
  type OwnedVolume,
  type StoredVolume,
  type VolumeRestore,
} from '../domain/volumes';

/** What a stored volume says, the server it is on and how its removal goes. */
const ON_SERVER = {
  node: { select: { name: true, status: true } },
  removal: { select: { state: true, error: true, deadline: true, createdAt: true } },
} as const;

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
    { nodeId, environmentId, usage }: VolumeFilter,
    limit: number,
  ): Promise<OwnedVolume[]> {
    const { client } = this.database;
    const sizes = await client.volume.findMany({
      where: {
        organizationId,
        nodeId,
        environmentId,
        ...(usage ? { usedBytes: { not: null }, node: { status: { not: 'removed' } } } : {}),
      },
      select: { id: true, name: true, sizeBytes: true, usedBytes: true, detachedAt: true },
    });
    // The level is the domain's to tell, so it is not told again in SQL: one short row per volume
    // is read, as each placement does, and the rest of them for those that are listed.
    return this.owned(
      fullest(sizes.map(measured), usage)
        .slice(0, limit)
        .map((volume) => volume.id),
    );
  }

  async backupsIn(environmentIds: readonly string[]): Promise<VolumeBackups[]> {
    const volumes = await this.database.client.volume.findMany({
      where: {
        environmentId: { in: [...environmentIds] },
        applicationId: { not: null },
        detachedAt: null,
      },
      select: { id: true, name: true },
    });
    const backups = await this.backups(volumes.map(({ id }) => id));
    return volumes.flatMap((volume) => {
      const backup = backups.get(volume.id);
      return backup ? [{ ...volume, backup }] : [];
    });
  }

  async owned(ids: readonly string[]): Promise<OwnedVolume[]> {
    const { client } = this.database;
    const rows = await client.volume.findMany({
      where: { id: { in: [...ids] } },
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
    const backups = await this.backups(
      rows.flatMap(({ id, databaseId }) => (databaseId === null ? [id] : [])),
    );
    const restores = await this.restores(rows.filter((row) => row.detachedAt).map(({ id }) => id));
    return ids.flatMap((id) => {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row) return [];
      const { project, ...environment } = row.environment;
      const application = applications.find(({ id }) => id === row.applicationId) ?? null;
      const database = databases.find(({ id }) => id === row.databaseId) ?? null;
      const backup = backups.get(id) ?? null;
      // Asked for the detached ones, and the answer names the volumes on their other side too.
      const restore = (row.detachedAt && restores.get(id)) ?? null;
      return [
        { ...storedVolume(row), application, database, project, environment, backup, restore },
      ];
    });
  }

  /** As a database's (PrismaDatabaseStore.backups): one look in a partial index for each. */
  private async backups(ids: readonly string[]): Promise<Map<string, BackupStanding>> {
    if (!ids.length) return new Map();
    const rows = await this.database.client.$queryRaw<BackupsRow[]>`
      SELECT v.id, s.cron, s.keep, s.set_at AS "setAt", s.skipped_at AS "skippedAt",
        s.skip_reason AS "skipReason",
        (SELECT t.retention FROM backup_targets t WHERE t.is_default) AS retention,
        (SELECT b.ended_at FROM backups b WHERE b.volume_id = v.id AND b.state = 'succeeded'
          AND b.deleted_at IS NULL ORDER BY b.ordinal DESC LIMIT 1) AS "lastSucceededAt",
        EXISTS (SELECT 1 FROM backups b WHERE b.volume_id = v.id AND b.ended_at IS NULL
          AND b.state = ANY(${[...COPYING]}::text[])) AS underway
      FROM unnest(${[...ids]}::uuid[]) AS v(id)
        LEFT JOIN backup_schedules s ON s.volume_id = v.id`;
    return new Map(rows.map((row) => [row.id, backupsOf(row)]));
  }

  /** The last restore that each of these detached volumes has to do with. */
  private async restores(ids: readonly string[]): Promise<Map<string, VolumeRestore>> {
    if (!ids.length) return new Map();
    const among = { in: [...ids] };
    const rows = await this.database.client.restore.findMany({
      where: { OR: [{ volumeId: among }, { previousVolumeId: among }] },
      orderBy: { ordinal: 'asc' },
    });
    const found = new Map<string, VolumeRestore>();
    // The last one of each wins: what a restore brought may be replaced by the next.
    for (const { volumeId, previousVolumeId, backupId, state, endedAt, createdAt } of rows) {
      const at = endedAt ?? createdAt;
      if (volumeId && (endedAt === null || state === 'failed'))
        found.set(volumeId, { what: endedAt ? 'failed' : 'fills', backupId, at });
      if (previousVolumeId) found.set(previousVolumeId, { what: 'replaced', backupId, at });
    }
    return found;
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

  async lockOfApplication(applicationId: string): Promise<void> {
    await this.database.client.$queryRaw`
      SELECT id FROM volumes WHERE application_id = ${applicationId}::uuid ORDER BY id FOR UPDATE`;
  }

  async attach(ids: readonly string[], now: Date): Promise<void> {
    await this.mark(ids, { detachedAt: null, removalActionId: null }, now);
  }

  async resize(id: string, sizeBytes: number, now: Date): Promise<void> {
    await this.database.client.volume.updateMany({
      where: { id },
      data: { sizeBytes: BigInt(sizeBytes), updatedAt: now },
    });
  }

  async rename(id: string, name: string, now: Date): Promise<void> {
    await this.database.client.volume.updateMany({ where: { id }, data: { name, updatedAt: now } });
  }

  async detach(ids: readonly string[], now: Date): Promise<void> {
    await this.mark(ids, { detachedAt: now }, now);
  }

  async find(organizationId: string, id: string): Promise<OwnedVolume | undefined> {
    const found = await this.database.client.volume.findFirst({
      where: { id, organizationId },
      select: { id: true },
    });
    return found ? (await this.owned([found.id])).at(0) : undefined;
  }

  async lock(
    { organizationId, projectId, environmentId }: Parameters<VolumeStore['lock']>[0],
    id: string,
  ): Promise<RemovableVolume | undefined> {
    const { client } = this.database;
    const locked = await client.$queryRaw<{ nodeId: string }[]>`
      SELECT node_id AS "nodeId" FROM volumes
      WHERE id = ${id}::uuid AND organization_id = ${organizationId}::uuid
        AND project_id = ${projectId}::uuid AND environment_id = ${environmentId}::uuid
      FOR UPDATE`;
    const nodeId = locked.at(0)?.nodeId;
    if (nodeId === undefined) return undefined;
    const volume = (await this.owned([id])).at(0);
    const node = await client.node.findUnique({
      where: { id: nodeId },
      select: { status: true, lastHeartbeatAt: true },
    });
    const restores = await client.restore.count({
      where: {
        state: { in: ['restoring', 'switching'] },
        OR: [{ volumeId: id }, { previousVolumeId: id }],
      },
    });
    return volume && node
      ? {
          volume,
          server: { ...node, status: node.status as NodeStatus },
          restoring: restores > 0,
        }
      : undefined;
  }

  async askRemoval(id: string, removalActionId: string, now: Date): Promise<void> {
    await this.mark([id], { removalActionId }, now);
  }

  async removedBy(organizationId: string, actionId: string): Promise<OwnedVolume | undefined> {
    const found = await this.database.client.volume.findFirst({
      where: { organizationId, removalActionId: actionId },
      select: { id: true },
    });
    return found ? (await this.owned([found.id])).at(0) : undefined;
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.database.client.volume.deleteMany({
      where: { id, detachedAt: { not: null } },
    });
    return deleted.count === 1;
  }

  async made(ids: readonly string[], now: Date): Promise<void> {
    await this.mark(ids, { madeAt: now }, now);
  }

  private async mark(
    ids: readonly string[],
    data: {
      readonly detachedAt?: Date | null;
      readonly madeAt?: Date;
      readonly removalActionId?: string | null;
    },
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
  row: Volume & {
    readonly node: { readonly name: string; readonly status: string };
    readonly removal: Pick<AgentAction, 'state' | 'error' | 'deadline' | 'createdAt'> | null;
  },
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
    removal: row.removal && {
      askedAt: row.removal.createdAt,
      deadline: row.removal.deadline,
      state: row.removal.state as AgentActionState,
      error: row.removal.error,
    },
  };
}
