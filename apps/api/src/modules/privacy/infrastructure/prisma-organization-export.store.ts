import { Injectable } from '@nestjs/common';

import type { Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ExportRecord, OrganizationExportStore } from '../application/ports';

type Row = { readonly id: string } & Record<string, unknown>;
type Client = Prisma.TransactionClient;
type Reader = (
  client: Client,
  organizationId: string,
  after: { id?: { gt: string } },
  limit: number,
) => Promise<Row[]>;

const iso = (value: Date | null | undefined): string | null => value?.toISOString() ?? null;

/**
 * What each record of an organization's export holds (#710). Each reader names its columns:
 * a secret's value, a registry password, a token's hash, a GitHub App's keys and a join token
 * are never selected, so they never reach a line.
 */
const READERS: Readonly<Record<ExportRecord, Reader>> = {
  organization: async (client, organizationId, after) =>
    after.id
      ? []
      : (
          await client.organization.findMany({
            where: { id: organizationId },
            select: {
              id: true,
              name: true,
              slug: true,
              createdAt: true,
              deletionRequestedAt: true,
              purgeAt: true,
            },
          })
        ).map((row) => ({
          ...row,
          createdAt: iso(row.createdAt),
          deletionRequestedAt: iso(row.deletionRequestedAt),
          purgeAt: iso(row.purgeAt),
        })),
  // Its own limits, set by the operator; a null keeps the installation's default (ADR 0037).
  quota: async (client, organizationId, after) =>
    after.id
      ? []
      : (await client.organizationQuota.findMany({ where: { organizationId } })).map(
          ({ organizationId: id, ...row }) => ({
            id,
            servers: row.servers,
            registryBytes: row.registryBytes?.toString() ?? null,
            logBytesPerDay: row.logBytesPerDay?.toString() ?? null,
            deploymentsPerHour: row.deploymentsPerHour,
            apiRequestsPerMinute: row.apiRequestsPerMinute,
            updatedAt: iso(row.updatedAt),
          }),
        ),
  // What the control plane measured of it: its images in the registry, its logs of one day.
  usage: async (client, organizationId, after) =>
    after.id
      ? []
      : (await client.organizationUsage.findMany({ where: { organizationId } })).map(
          ({ organizationId: id, ...row }) => ({
            id,
            registryBytes: row.registryBytes.toString(),
            registryMeasuredAt: iso(row.registryMeasuredAt),
            logDay: row.logDay?.toISOString().slice(0, 10) ?? null,
            logBytes: row.logBytes.toString(),
            logVolumeReachedAt: iso(row.logVolumeReachedAt),
            updatedAt: iso(row.updatedAt),
          }),
        ),
  // The versions of the DPA its owners accepted for it (ADR 0037, section 9), by whom and when.
  dpa_acceptance: async (client, organizationId, after, limit) =>
    (
      await client.legalAcceptance.findMany({
        where: { organizationId, document: 'dpa', ...after },
        select: { id: true, version: true, userId: true, acceptedAt: true },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({
      id: row.id,
      document: 'dpa',
      version: row.version,
      acceptedBy: row.userId,
      acceptedAt: iso(row.acceptedAt),
    })),
  member: async (client, organizationId, after, limit) =>
    (
      await client.membership.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          userId: true,
          orgRole: true,
          createdAt: true,
          user: { select: { email: true, displayName: true, status: true } },
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map(({ user, ...row }) => ({
      id: row.id,
      accountId: row.userId,
      email: user.email,
      displayName: user.displayName,
      accountStatus: user.status,
      role: row.orgRole,
      createdAt: iso(row.createdAt),
    })),
  project: async (client, organizationId, after, limit) =>
    (
      await client.project.findMany({
        where: { organizationId, ...after },
        select: { id: true, name: true, slug: true, gitWriteMode: true, createdAt: true },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt) })),
  environment: async (client, organizationId, after, limit) =>
    (
      await client.environment.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          projectId: true,
          name: true,
          kind: true,
          failoverPolicy: true,
          protected: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt) })),
  role_binding: async (client, organizationId, after, limit) =>
    (
      await client.roleBinding.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          membershipId: true,
          projectId: true,
          environmentId: true,
          role: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt) })),
  application: async (client, organizationId, after, limit) =>
    (
      await client.application.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          projectId: true,
          environmentId: true,
          name: true,
          source: true,
          repository: true,
          branch: true,
          configPath: true,
          commitSha: true,
          config: true,
          configSha: true,
          createdBy: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) })),
  // Write-only (SPEC 9): the name and the version, never the value.
  secret: async (client, organizationId, after, limit) =>
    (
      await client.secret.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          projectId: true,
          environmentId: true,
          name: true,
          version: true,
          updatedBy: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) })),
  // The host, the user name and the version, never the password (ADR 0019).
  registry_credential: async (client, organizationId, after, limit) =>
    (
      await client.registryCredential.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          server: true,
          username: true,
          version: true,
          updatedBy: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) })),
  // Where its backups go: never the credentials nor a key, the public one included (ADR 0038).
  backup_target: async (client, organizationId, after, limit) =>
    (
      await client.backupTarget.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          name: true,
          endpoint: true,
          region: true,
          bucket: true,
          prefix: true,
          pathStyle: true,
          retention: true,
          isDefault: true,
          testedAt: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({
      ...row,
      testedAt: iso(row.testedAt),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
  // Whom it orders servers from: never the key, nor its end (ADR 0044).
  server_provider: async (client, organizationId, after, limit) =>
    (
      await client.serverProvider.findMany({
        where: { organizationId, ...after },
        select: { id: true, provider: true, triedAt: true, createdAt: true, updatedAt: true },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({
      ...row,
      triedAt: iso(row.triedAt),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
  server_order: async (client, organizationId, after, limit) =>
    (
      await client.serverOrder.findMany({
        where: { organizationId, ...after },
        omit: { organizationId: true, keyVersion: true },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map(({ type, ...row }) => ({
      ...row,
      // `type` is the kind of record, on every line of the export.
      serverType: type,
      serverId: row.serverId === null ? null : Number(row.serverId),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
  backup_schedule: async (client, organizationId, after, limit) =>
    (
      await client.backupSchedule.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          databaseId: true,
          volumeId: true,
          cron: true,
          keep: true,
          pause: true,
          restoreTestsSince: true,
          lastRunAt: true,
          createdAt: true,
          setAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({
      ...row,
      restoreTestsSince: iso(row.restoreTestsSince),
      lastRunAt: iso(row.lastRunAt),
      createdAt: iso(row.createdAt),
      setAt: iso(row.setAt),
    })),
  // Each archive's place, which the recovery key opens there: never the random bytes it starts with.
  backup: async (client, organizationId, after, limit) =>
    (
      await client.backup.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          projectId: true,
          environmentId: true,
          subject: true,
          databaseId: true,
          databaseName: true,
          engine: true,
          major: true,
          applicationId: true,
          applicationName: true,
          volumeId: true,
          volumeName: true,
          pause: true,
          targetId: true,
          endpoint: true,
          bucket: true,
          objectKey: true,
          state: true,
          failure: true,
          scheduled: true,
          sizeBytes: true,
          sha256: true,
          createdAt: true,
          endedAt: true,
          deletedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({
      ...row,
      sizeBytes: row.sizeBytes?.toString() ?? null,
      createdAt: iso(row.createdAt),
      endedAt: iso(row.endedAt),
      deletedAt: iso(row.deletedAt),
    })),
  restore: async (client, organizationId, after, limit) =>
    (
      await client.restore.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          projectId: true,
          environmentId: true,
          backupId: true,
          applicationId: true,
          deploymentId: true,
          databaseId: true,
          volumeId: true,
          inPlace: true,
          state: true,
          failure: true,
          createdAt: true,
          endedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt), endedAt: iso(row.endedAt) })),
  // Of a backup, which has one at most: its id is that backup's.
  restore_test: async (client, organizationId, after, limit) =>
    (
      await client.restoreTest.findMany({
        where: { organizationId, ...(after.id ? { backupId: after.id } : {}) },
        select: {
          backupId: true,
          databaseId: true,
          nodeId: true,
          state: true,
          reason: true,
          expectedTables: true,
          foundTables: true,
          createdAt: true,
          endedAt: true,
        },
        orderBy: { backupId: 'asc' },
        take: limit,
      })
    ).map(({ backupId, ...row }) => ({
      id: backupId,
      ...row,
      expectedTables: row.expectedTables === null ? null : Number(row.expectedTables),
      foundTables: row.foundTables === null ? null : Number(row.foundTables),
      createdAt: iso(row.createdAt),
      endedAt: iso(row.endedAt),
    })),
  // Its identity on GitHub, never its private key, webhook secret or client secret (ADR 0031).
  // Named by its identifier on GitHub: an organization has several (ADR 0042).
  github_app: async (client, organizationId, after, limit) =>
    (
      await client.githubApp.findMany({
        where: { organizationId, ...(after.id ? { appId: { gt: BigInt(after.id.gt) } } : {}) },
        orderBy: { appId: 'asc' },
        take: limit,
        select: {
          appId: true,
          slug: true,
          name: true,
          ownerLogin: true,
          clientId: true,
          createdBy: true,
          createdAt: true,
        },
      })
    ).map((row) => ({
      id: row.appId.toString(),
      ...row,
      appId: row.appId.toString(),
      createdAt: iso(row.createdAt),
    })),
  release: async (client, organizationId, after, limit) =>
    (
      await client.release.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          applicationId: true,
          number: true,
          image: true,
          imageDigest: true,
          configSha: true,
          commitSha: true,
          createdBy: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt) })),
  deployment: async (client, organizationId, after, limit) =>
    (
      await client.deployment.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          applicationId: true,
          releaseId: true,
          state: true,
          trigger: true,
          actorId: true,
          error: true,
          startedAt: true,
          finishedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, startedAt: iso(row.startedAt), finishedAt: iso(row.finishedAt) })),
  domain: async (client, organizationId, after, limit) =>
    (
      await client.domain.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          applicationId: true,
          hostname: true,
          automatic: true,
          createdAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt) })),
  server: async (client, organizationId, after, limit) =>
    (
      await client.node.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          name: true,
          status: true,
          labels: true,
          facts: true,
          publicAddresses: true,
          applicationDomain: true,
          createdAt: true,
          lastHeartbeatAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({
      ...row,
      createdAt: iso(row.createdAt),
      lastHeartbeatAt: iso(row.lastHeartbeatAt),
    })),
  // Where each volume is and its declared size, never what it holds (ADR 0038).
  volume: async (client, organizationId, after, limit) =>
    (
      await client.volume.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          projectId: true,
          environmentId: true,
          applicationId: true,
          databaseId: true,
          nodeId: true,
          name: true,
          dockerName: true,
          sizeBytes: true,
          usedBytes: true,
          measuredAt: true,
          detachedAt: true,
          madeAt: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map(({ nodeId, ...row }) => ({
      ...row,
      serverId: nodeId,
      sizeBytes: row.sizeBytes.toString(),
      usedBytes: row.usedBytes?.toString() ?? null,
      measuredAt: iso(row.measuredAt),
      detachedAt: iso(row.detachedAt),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
  // What each database is, never what it holds (ADR 0038).
  database: async (client, organizationId, after, limit) =>
    (
      await client.database.findMany({
        where: { organizationId, ...after },
        select: {
          id: true,
          projectId: true,
          environmentId: true,
          name: true,
          engine: true,
          major: true,
          image: true,
          cpuMillis: true,
          memoryBytes: true,
          diskBytes: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({
      ...row,
      memoryBytes: row.memoryBytes.toString(),
      diskBytes: row.diskBytes.toString(),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    })),
  // The name, never the password (ADR 0038, section 4).
  database_login: async (client, organizationId, after, limit) =>
    (
      await client.databaseLogin.findMany({
        where: { organizationId, ...after },
        select: { id: true, databaseId: true, name: true, createdAt: true, retiredAt: true },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((row) => ({ ...row, createdAt: iso(row.createdAt), retiredAt: iso(row.retiredAt) })),
  audit_event: async (client, organizationId, after, limit) =>
    (
      await client.auditEvent.findMany({
        where: { organizationId, ...after },
        orderBy: { id: 'asc' },
        take: limit,
      })
    ).map((event) => ({
      id: event.id,
      action: event.action,
      actor: {
        kind: event.actorKind,
        id: event.actorId,
        ip: event.ip,
        through: event.through,
      },
      target: { type: event.targetType, id: event.targetId },
      metadata: event.metadata,
      createdAt: iso(event.createdAt),
    })),
};

@Injectable()
export class PrismaOrganizationExportStore implements OrganizationExportStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  page(
    organizationId: string,
    kind: ExportRecord,
    after: string | undefined,
    limit: number,
  ): Promise<Row[]> {
    return this.database.runTenant(organizationId, () =>
      READERS[kind](
        this.database.client,
        organizationId,
        after ? { id: { gt: after } } : {},
        limit,
      ),
    );
  }

  async claimExport(organizationId: string, since: Date, now: Date): Promise<boolean> {
    const result = await this.database.client.organization.updateMany({
      where: {
        id: organizationId,
        OR: [{ exportedAt: null }, { exportedAt: { lte: since } }],
      },
      data: { exportedAt: now, updatedAt: now },
    });
    return result.count === 1;
  }

  async lastExport(organizationId: string): Promise<Date | null> {
    const row = await this.database.client.organization.findFirst({
      where: { id: organizationId },
      select: { exportedAt: true },
    });
    return row?.exportedAt ?? null;
  }
}
