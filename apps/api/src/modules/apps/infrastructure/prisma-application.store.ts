import { Injectable } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { ConflictError, NotFoundError } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import {
  type ApplicationStore,
  type ConnectedApplication,
  type DomainSync,
  type FollowerPage,
  type GitWriteMode,
  MAX_FOLLOWERS,
  type RepositoryFollower,
  type RepositoryHead,
} from '../application/ports';
import type {
  Application,
  ApplicationConfig,
  ApplicationHost,
  ApplicationRepository,
  ApplicationTarget,
  PendingConfigFile,
} from '../domain/application';
import { runsControlPlane } from '../../fleet/domain/control-plane-upgrade';
import type { NodeFacts, NodeStatus } from '../../fleet/domain/node';

const MAX_LISTED = 500;
/** Placement spreads replicas over at most this many nodes long before the bound matters. */
const MAX_HOSTS = 200;

@Injectable()
export class PrismaApplicationStore implements ApplicationStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async create(
    target: ApplicationTarget,
    config: ApplicationConfig,
    configSha: string,
    actorId: string,
    now: Date,
    repository: ApplicationRepository | null = null,
  ): Promise<Application | undefined> {
    const id = uuidv7();
    const insertion = this.database.client.application.createMany({
      data: {
        id,
        ...target,
        name: config.name,
        source: config.source,
        ...(repository
          ? {
              installationId: BigInt(repository.installationId),
              repositoryId: BigInt(repository.repositoryId),
              repository: repository.fullName,
              branch: repository.branch,
              configPath: repository.configPath,
              commitSha: repository.commitSha,
              ...pendingColumns(repository.pending),
            }
          : {}),
        config: JSON.parse(config.canonical) as object,
        configSha,
        createdBy: actorId,
        createdAt: now,
        updatedAt: now,
      },
      skipDuplicates: true,
    });
    const inserted = await insertion.catch(nameOfDatabase);
    if (inserted.count !== 1) return undefined;
    return {
      id,
      ...target,
      name: config.name,
      source: config.source,
      repository,
      config: config.config,
      configSha,
      createdBy: actorId,
      createdAt: now,
      updatedAt: now,
    };
  }

  async replaceConfig(
    application: Application,
    expectedSha: string,
    config: ApplicationConfig,
    configSha: string,
    now: Date,
    head?: RepositoryHead,
  ): Promise<Application | undefined> {
    const repository =
      head && application.repository
        ? withPending(
            { ...application.repository, fullName: head.fullName, commitSha: head.commitSha },
            null,
          )
        : application.repository;
    // Compare-and-swap on the configuration hash: a concurrent edit makes this one fail.
    const updated = await this.database.client.application.updateMany({
      where: {
        id: application.id,
        organizationId: application.organizationId,
        configSha: expectedSha,
        ...(head ? { source: 'git' } : {}),
      },
      data: {
        config: JSON.parse(config.canonical) as object,
        configSha,
        ...(head
          ? { repository: head.fullName, commitSha: head.commitSha, ...pendingColumns() }
          : {}),
        updatedAt: now,
      },
    });
    if (updated.count !== 1) return undefined;
    return { ...application, repository, config: config.config, configSha, updatedAt: now };
  }

  async placeConfigFile(
    current: Application & { readonly repository: ApplicationRepository },
    pending: PendingConfigFile | null,
    now: Date,
    commitSha = current.repository.commitSha,
  ): Promise<Application & { readonly repository: ApplicationRepository }> {
    // `updatedAt` moves: a push read before this one is applied again rather than over it.
    const updated = await this.database.client.application.updateMany({
      where: { id: current.id, organizationId: current.organizationId, source: 'git' },
      data: { commitSha, ...pendingColumns(pending), updatedAt: now },
    });
    if (updated.count !== 1) throw new NotFoundError('application');
    return {
      ...current,
      repository: withPending({ ...current.repository, commitSha }, pending),
      updatedAt: now,
    };
  }

  async syncDomains(
    application: Pick<Application, 'id' | 'organizationId'>,
    hostnames: readonly string[],
    now: Date,
  ): Promise<DomainSync> {
    const { id: applicationId, organizationId } = application;
    // A domain the configuration drops stays reserved while a placed release still serves it
    // (#302); one it lists again is reserved as before. An automatic address is not the
    // configuration's to drop: the next placement does (ADR 0039).
    await this.database.client.domain.updateMany({
      where: {
        applicationId,
        hostname: { notIn: [...hostnames] },
        releasingAt: null,
        automatic: false,
      },
      data: { releasingAt: now },
    });
    await this.database.client.domain.updateMany({
      where: { applicationId, hostname: { in: [...hostnames] }, releasingAt: { not: null } },
      data: { releasingAt: null },
    });
    const released = await this.releaseUnservedDomains(application);
    await this.database.client.domain.createMany({
      data: hostnames.map((hostname) => ({
        id: uuidv7(),
        organizationId,
        applicationId,
        hostname,
        createdAt: now,
      })),
      skipDuplicates: true,
    });
    // Anything still not ours lost to an existing claim of another application.
    const owned = await this.database.client.domain.findMany({
      where: { applicationId, hostname: { in: [...hostnames] } },
      select: { hostname: true },
    });
    const mine = new Set(owned.map((row) => row.hostname));
    return { taken: hostnames.find((hostname) => !mine.has(hostname)), released };
  }

  async releaseUnservedDomains(
    application: Pick<Application, 'id' | 'organizationId'>,
  ): Promise<string[]> {
    // One statement, so one snapshot: a reservation is kept when a release of the application
    // lists the domain and has placed replicas (the pipeline stops replicas only once their route
    // no longer needs them), or belongs to a deployment not finished yet, which routes the
    // domains of its snapshot, or when the route recorded with a placed replica has it (an
    // automatic address is in no configuration). All of them are kept while a route change of the application is
    // not settled on a node: one still under way (it can still apply, whatever happened since),
    // or one that ended without effect while the route there may still serve them, until a later
    // route change on that node succeeds. That is a failed change of either kind, and a route
    // removal that never ran (cancelled, expired or compensated): the route it was to remove is
    // still there. An addition that never ran installed nothing. Separate reads could each see a
    // different state.
    const rows = await this.database.client.$queryRaw<{ hostname: string }[]>`
      DELETE FROM domains d
      WHERE d.organization_id = ${application.organizationId}::uuid
        AND d.application_id = ${application.id}::uuid
        AND d.releasing_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM agent_actions aa
          JOIN nodes n ON n.organization_id = aa.organization_id AND n.id = aa.node_id
          WHERE aa.organization_id = d.organization_id
            AND aa.application_id = d.application_id
            AND aa.kind IN ('upsertRoute', 'removeRoute')
            AND n.status <> 'removed'
            AND (
              aa.state IN ('queued', 'pending', 'running', 'compensating')
              OR (
                (
                  aa.state = 'failed'
                  OR (
                    aa.kind = 'removeRoute'
                    AND aa.state IN ('cancelled', 'expired', 'compensated')
                  )
                )
                AND NOT EXISTS (
                  SELECT 1 FROM agent_actions later
                  WHERE later.organization_id = aa.organization_id
                    AND later.application_id = aa.application_id
                    AND later.node_id = aa.node_id
                    AND later.kind IN ('upsertRoute', 'removeRoute')
                    AND later.state = 'succeeded'
                    AND later.created_at > aa.created_at
                )
              )
            )
        )
        AND NOT EXISTS (
          SELECT 1 FROM allocations a
          WHERE a.organization_id = d.organization_id
            AND a.application_id = d.application_id
            AND a.state = 'placed'
            AND d.hostname = ANY (a.route_hosts)
        )
        AND NOT EXISTS (
          SELECT 1 FROM releases r
          WHERE r.organization_id = d.organization_id
            AND r.application_id = d.application_id
            AND jsonb_typeof(r.config -> 'domains') = 'array'
            AND (r.config -> 'domains') ? d.hostname
            AND (
              EXISTS (SELECT 1 FROM allocations a WHERE a.release_id = r.id AND a.state = 'placed')
              OR EXISTS (
                SELECT 1 FROM deployments dp
                WHERE dp.release_id = r.id
                  AND dp.state NOT IN ('succeeded', 'failed', 'cancelled', 'rolled_back')
              )
            )
        )
      RETURNING d.hostname`;
    return rows.map((row) => row.hostname).sort();
  }

  async addressLabel(
    { id, organizationId, name }: Pick<Application, 'id' | 'organizationId' | 'name'>,
    choose: (taken: boolean) => string,
  ): Promise<string> {
    const { client } = this.database;
    const given = await client.application.findFirst({
      where: { id, organizationId },
      select: { addressLabel: true },
    });
    if (given?.addressLabel) return given.addressLabel;
    const taken = await client.application.count({ where: { organizationId, addressLabel: name } });
    const label = choose(taken > 0);
    await client.application.updateMany({
      where: { id, organizationId, addressLabel: null },
      data: { addressLabel: label },
    });
    return label;
  }

  async claimAutomatic(
    { id: applicationId, organizationId }: Pick<Application, 'id' | 'organizationId'>,
    hostnames: readonly string[],
    now: Date,
  ): Promise<{ mine: ReadonlySet<string>; claimed: readonly string[] }> {
    const { client } = this.database;
    const claimed = await client.domain.createManyAndReturn({
      data: hostnames.map((hostname) => ({
        id: uuidv7(),
        organizationId,
        applicationId,
        hostname,
        automatic: true,
        createdAt: now,
      })),
      skipDuplicates: true,
      select: { hostname: true },
    });
    const wanted = { in: [...hostnames] };
    await client.domain.updateMany({
      where: { organizationId, applicationId, hostname: wanted },
      data: { automatic: true, releasingAt: null },
    });
    // One given no more is the configuration's again when it lists it, and goes otherwise.
    await client.$executeRaw`
      UPDATE domains d
      SET automatic = false,
          releasing_at = CASE
            WHEN jsonb_typeof(a.config -> 'domains') = 'array'
              AND (a.config -> 'domains') ? d.hostname THEN NULL
            ELSE ${now}::timestamptz
          END
      FROM applications a
      WHERE a.organization_id = d.organization_id
        AND a.id = d.application_id
        AND d.organization_id = ${organizationId}::uuid
        AND d.application_id = ${applicationId}::uuid
        AND d.automatic
        AND NOT (d.hostname = ANY (${[...hostnames]}::varchar[]))`;
    const owned = await client.domain.findMany({
      where: { organizationId, applicationId, hostname: wanted },
      select: { hostname: true },
    });
    return {
      mine: new Set(owned.map((row) => row.hostname)),
      claimed: claimed.map((row) => row.hostname).sort(),
    };
  }

  async automaticAddresses({
    id,
    organizationId,
  }: Pick<Application, 'id' | 'organizationId'>): Promise<{ hostname: string; https: boolean }[]> {
    return this.database.client.$queryRaw<{ hostname: string; https: boolean }[]>`
      SELECT host.name AS hostname, bool_and(a.route_tls = 'auto') AS https
      FROM allocations a
      JOIN releases r ON r.organization_id = a.organization_id AND r.id = a.release_id
      CROSS JOIN LATERAL unnest(a.route_hosts) AS host(name)
      WHERE a.organization_id = ${organizationId}::uuid
        AND a.application_id = ${id}::uuid
        AND a.state = 'placed'
        -- Null without domains.
        AND ((r.config -> 'domains') ? host.name) IS NOT TRUE
      GROUP BY host.name
      ORDER BY host.name`;
  }

  async find(target: ApplicationTarget, applicationId: string): Promise<Application | undefined> {
    const row = await this.database.client.application.findFirst({
      where: { ...target, id: applicationId },
    });
    return row ? application(row) : undefined;
  }

  async hasBackupTarget(organizationId: string): Promise<boolean> {
    const where = { organizationId, isDefault: true };
    return (await this.database.client.backupTarget.count({ where })) > 0;
  }

  async writeMode(target: ApplicationTarget): Promise<GitWriteMode> {
    const project = await this.database.client.project.findFirst({
      where: { organizationId: target.organizationId, id: target.projectId },
      select: { gitWriteMode: true },
    });
    // Anything else than a commit is a pull request: the more reversible one (ADR 0031).
    return project?.gitWriteMode === 'commit' ? 'commit' : 'pull_request';
  }

  async findById(organizationId: string, applicationId: string): Promise<Application | undefined> {
    const row = await this.database.client.application.findFirst({
      where: { organizationId, id: applicationId },
    });
    return row ? application(row) : undefined;
  }

  async lock(target: Pick<Application, 'id' | 'organizationId'>): Promise<boolean> {
    const rows = await this.database.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM applications
      WHERE organization_id = ${target.organizationId}::uuid AND id = ${target.id}::uuid
      FOR UPDATE`;
    return rows.length === 1;
  }

  async delete(target: Pick<Application, 'id' | 'organizationId'>): Promise<boolean> {
    const deleted = await this.database.client.application.deleteMany({
      where: { organizationId: target.organizationId, id: target.id },
    });
    return deleted.count === 1;
  }

  async hosts(application: Pick<Application, 'id' | 'organizationId'>): Promise<ApplicationHost[]> {
    const rows = await this.database.client.node.findMany({
      where: {
        organizationId: application.organizationId,
        status: { not: 'removed' },
        allocations: {
          some: {
            organizationId: application.organizationId,
            applicationId: application.id,
            state: 'placed',
            observation: { is: { state: 'running' } },
          },
        },
      },
      select: { status: true, lastHeartbeatAt: true, publicAddresses: true, facts: true },
      orderBy: { id: 'asc' },
      take: MAX_HOSTS,
    });
    return rows.map(({ facts, ...row }) => ({
      ...row,
      status: row.status as NodeStatus,
      runsControlPlane: runsControlPlane(facts as NodeFacts),
    }));
  }

  async followers(
    organizationId: string,
    push: { installationId: number; repositoryId: number; branch: string },
    page: FollowerPage = {},
  ): Promise<Application[]> {
    // Served by the partial index applications_repository_branch_idx.
    const rows = await this.database.client.application.findMany({
      where: {
        organizationId,
        source: 'git',
        repositoryId: BigInt(push.repositoryId),
        branch: push.branch,
        installationId: BigInt(push.installationId),
        ...(page.only
          ? { id: { in: [...page.only] } }
          : page.after
            ? { id: { gt: page.after } }
            : {}),
      },
      orderBy: { id: 'asc' },
      take: MAX_FOLLOWERS,
    });
    return rows.map(application);
  }

  async connections(
    organizationId: string,
    installations: readonly number[],
  ): Promise<{ items: ConnectedApplication[]; truncated: boolean }> {
    const page = (connected: boolean, take: number) => {
      const through = installations.map((id) => BigInt(id));
      return this.database.client.application.findMany({
        where: {
          organizationId,
          source: 'git',
          installationId: connected ? { in: through } : { notIn: through },
        },
        orderBy: [
          { environment: { project: { name: 'asc' } } },
          { environment: { name: 'asc' } },
          { name: 'asc' },
        ],
        take,
        include: { environment: { select: { name: true, project: { select: { name: true } } } } },
      });
    };
    // One more than shown tells whether the list stops short.
    const lost = await page(false, MAX_LISTED + 1);
    const rows = [...lost, ...(await page(true, MAX_LISTED + 1 - lost.length))];
    return {
      items: rows.slice(0, MAX_LISTED).flatMap((row) => {
        const { repository } = application(row);
        return repository
          ? [
              {
                id: row.id,
                name: row.name,
                projectId: row.projectId,
                projectName: row.environment.project.name,
                environmentId: row.environmentId,
                environmentName: row.environment.name,
                repository: repository.fullName,
                branch: repository.branch,
                installationId: repository.installationId,
              },
            ]
          : [];
      }),
      truncated: rows.length > MAX_LISTED,
    };
  }

  async connect(
    current: Application & { readonly repository: ApplicationRepository },
    to: { readonly installationId: number; readonly fullName: string },
    now: Date,
  ): Promise<Application> {
    // `updatedAt` moves: a push read before this one is applied again rather than over it.
    const updated = await this.database.client.application.updateMany({
      where: { id: current.id, organizationId: current.organizationId, source: 'git' },
      data: {
        installationId: BigInt(to.installationId),
        repository: to.fullName,
        updatedAt: now,
      },
    });
    if (updated.count !== 1) throw new NotFoundError('application');
    return { ...current, repository: { ...current.repository, ...to }, updatedAt: now };
  }

  async follower(
    organizationId: string,
    applicationId: string,
  ): Promise<RepositoryFollower | undefined> {
    const row = await this.database.client.application.findFirst({
      where: { id: applicationId, organizationId, source: 'git' },
      include: { environment: { select: { protected: true } } },
    });
    return row
      ? { application: application(row), protectedEnvironment: row.environment.protected }
      : undefined;
  }

  async list(target: ApplicationTarget): Promise<Application[]> {
    const rows = await this.database.client.application.findMany({
      where: target,
      orderBy: { name: 'asc' },
      take: MAX_LISTED,
    });
    return rows.map(application);
  }
}

/**
 * A name another application has is skipped, not thrown: the violation left is the trigger's, for
 * the name of a database of the environment (ADR 0038).
 */
function nameOfDatabase(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
    throw new ConflictError(
      'application_name_taken',
      'A database with this name already exists in the environment.',
    );
  throw error;
}

/** The columns of a file its branch does not hold yet (ADR 0039); all null once it does. */
function pendingColumns(pending?: PendingConfigFile | null) {
  return {
    configFileState: pending?.state ?? null,
    configFileRefusal: pending?.refusal ?? null,
    configPullRequest: pending?.pullRequest ?? null,
  };
}

function withPending(
  { pending: _before, ...repository }: ApplicationRepository,
  pending: PendingConfigFile | null,
): ApplicationRepository {
  return pending ? { ...repository, pending } : repository;
}

function pendingOf(row: {
  configFileState: string | null;
  configFileRefusal: string | null;
  configPullRequest: number | null;
}): PendingConfigFile | null {
  const { configFileState: state, configFileRefusal, configPullRequest } = row;
  if (state === null) return null;
  if (state !== 'writing' && state !== 'refused' && state !== 'proposed')
    throw new Error('Unknown configuration file state in storage.');
  return { state, refusal: configFileRefusal, pullRequest: configPullRequest };
}

function application(row: {
  id: string;
  organizationId: string;
  projectId: string;
  environmentId: string;
  name: string;
  source: string;
  installationId: bigint | null;
  repositoryId: bigint | null;
  repository: string | null;
  branch: string | null;
  configPath: string | null;
  commitSha: string | null;
  configFileState: string | null;
  configFileRefusal: string | null;
  configPullRequest: number | null;
  config: unknown;
  configSha: string;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}): Application {
  if (row.source !== 'image' && row.source !== 'git')
    throw new Error('Unknown application source in storage.');
  // The table's CHECK sets every repository column for a Git application, and none otherwise.
  const repository =
    row.source === 'git' &&
    row.installationId !== null &&
    row.repositoryId !== null &&
    row.repository !== null &&
    row.branch !== null &&
    row.configPath !== null &&
    row.commitSha !== null
      ? withPending(
          {
            installationId: Number(row.installationId),
            repositoryId: Number(row.repositoryId),
            fullName: row.repository,
            branch: row.branch,
            configPath: row.configPath,
            commitSha: row.commitSha,
          },
          pendingOf(row),
        )
      : null;
  if ((row.source === 'git') !== (repository !== null))
    throw new Error('Inconsistent application source in storage.');
  return {
    id: row.id,
    organizationId: row.organizationId,
    projectId: row.projectId,
    environmentId: row.environmentId,
    name: row.name,
    source: row.source,
    repository,
    // Stored only after schema validation; the column CHECK keeps it an object.
    config: row.config as ShipkeepConfig,
    configSha: row.configSha,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
