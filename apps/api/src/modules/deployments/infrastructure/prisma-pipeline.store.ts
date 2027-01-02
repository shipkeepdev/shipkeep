import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { v7 as uuidv7 } from 'uuid';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { actionReason } from '../../fleet/domain/agent-action';
import { ENVIRONMENT_SUBNETS } from '../../fleet/domain/wireguard';
import type {
  PipelineApplication,
  PipelineStore,
  PlacementReading,
  RoutedAddress,
  StoredAllocation,
} from '../application/ports';
import type { StepOutcome, StepState } from '../domain/pipeline';
import type { EnvironmentOnServer } from '../domain/private-addresses';
import { zoneOf } from '../domain/private-network-set';

import { sentSet } from './prisma-private-network.store';
import {
  type NodeLoad,
  nodeLoads,
  type NodeView,
  type ReplacingRelease,
  unrecordedVolumes,
  withLastServers,
  withVolumes,
} from '../domain/placement';
import type { Release } from '../domain/release';

const STEP_STATES: readonly StepState[] = [
  'queued',
  'pending',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'compensating',
  'compensated',
  'expired',
];
const UNFINISHED: ReadonlySet<StepState> = new Set([
  'queued',
  'pending',
  'running',
  'compensating',
]);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** A deployment has a few steps per replica and node; anything more is not ours to read. */
const MAX_STEPS = 2000;

@Injectable()
export class PrismaPipelineStore implements PipelineStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async allocations(applicationId: string): Promise<StoredAllocation[]> {
    const rows = await this.database.client.allocation.findMany({
      where: { applicationId, state: 'placed' },
      orderBy: [{ releaseId: 'asc' }, { replica: 'asc' }],
      include: { node: { select: { status: true } } },
    });
    return rows.flatMap(({ releaseId, ...row }) =>
      releaseId === null
        ? []
        : [
            {
              id: row.id,
              releaseId,
              index: row.replica,
              nodeId: row.nodeId,
              container: row.container,
              port: row.port,
              route: { hosts: row.routeHosts, tls: row.routeTls === 'off' ? 'off' : 'auto' },
              cpuMillis: row.cpuMillis,
              memoryBytes: Number(row.memoryBytes),
              ...(row.node.status === 'removed' ? { serverRemoved: true } : {}),
            },
          ],
    );
  }

  async place(
    organizationId: string,
    applicationId: string,
    releaseId: string,
    replicas: readonly Omit<StoredAllocation, 'id' | 'releaseId'>[],
    now: Date,
  ): Promise<boolean> {
    const inserted = await this.database.client.allocation.createMany({
      data: replicas.map((replica) => ({
        id: uuidv7(),
        organizationId,
        applicationId,
        releaseId,
        nodeId: replica.nodeId,
        replica: replica.index,
        container: replica.container,
        port: replica.port,
        routeHosts: [...replica.route.hosts],
        routeTls: replica.route.tls,
        cpuMillis: replica.cpuMillis,
        memoryBytes: BigInt(replica.memoryBytes),
        state: 'placed',
        createdAt: now,
        updatedAt: now,
      })),
      skipDuplicates: true,
    });
    return inserted.count === replicas.length;
  }

  async stop(applicationId: string, releaseIds: readonly string[], now: Date): Promise<void> {
    await this.database.client.allocation.updateMany({
      where: { applicationId, releaseId: { in: [...releaseIds] }, state: 'placed' },
      data: { state: 'stopped', updatedAt: now },
    });
  }

  async recordDigest(releaseId: string, digest: string): Promise<boolean> {
    if (!DIGEST.test(digest)) return false;
    // Write-once, also enforced by the releases_write_once trigger and the column grant.
    const updated = await this.database.client.release.updateMany({
      where: { id: releaseId, imageDigest: null },
      data: { imageDigest: digest },
    });
    return updated.count === 1;
  }

  async release(releaseId: string): Promise<Release | undefined> {
    const row = await this.database.client.release.findFirst({ where: { id: releaseId } });
    if (!row) return undefined;
    const config: unknown = row.config;
    return {
      id: row.id,
      organizationId: row.organizationId,
      applicationId: row.applicationId,
      number: row.number,
      image: row.image,
      imageDigest: row.imageDigest,
      config: config as ShipkeepConfig,
      configSha: row.configSha,
      commitSha: row.commitSha,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
    };
  }

  steps(deploymentId: string): Promise<Map<string, StepOutcome>> {
    return this.stepsUnder(`d:${deploymentId}:`);
  }

  async stepsUnder(prefix: string): Promise<Map<string, StepOutcome>> {
    const rows = await this.database.client.agentAction.findMany({
      where: { idempotencyKey: { startsWith: prefix } },
      select: {
        idempotencyKey: true,
        state: true,
        result: true,
        error: true,
        completedAt: true,
        node: { select: { status: true } },
      },
      take: MAX_STEPS,
    });
    return new Map(
      rows.map(({ node, ...row }) => {
        const step = outcome(row);
        // A removed server answers nothing more: what it had not finished never ends.
        const lost = node.status === 'removed' && UNFINISHED.has(step.state);
        return [row.idempotencyKey, lost ? { ...step, state: 'expired' } : step];
      }),
    );
  }

  async nodes(organizationId: string): Promise<NodeView[]> {
    const rows = await this.database.client.node.findMany({
      where: { organizationId, status: { not: 'removed' } },
      orderBy: { name: 'asc' },
      take: 1000,
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      lastHeartbeatAt: row.lastHeartbeatAt,
      labels: record(row.labels, (value) => (typeof value === 'string' ? value : undefined)),
      facts: record(row.facts, (value) =>
        typeof value === 'string' || typeof value === 'number' ? value : undefined,
      ),
      wireguardIp: row.wireguardIp,
      wireguardPublicKey: row.wireguardPublicKey,
      privateNetworkUnready: row.privateNetworkUnready,
      applicationDomain: row.applicationDomain,
      publicAddresses: row.publicAddresses,
    }));
  }

  async routedAddresses(allocationIds: readonly string[]): Promise<Map<string, RoutedAddress>> {
    if (allocationIds.length === 0) return new Map();
    const rows = await this.database.client.containerAddress.findMany({
      where: { allocationId: { in: [...allocationIds] }, releasedVersion: null },
      select: {
        organizationId: true,
        nodeId: true,
        allocationId: true,
        subnetIndex: true,
        host: true,
        createdAt: true,
        subnet: {
          select: {
            namedVersion: true,
            node: { select: { wireguardIp: true, privateNetworkVersion: true } },
          },
        },
      },
    });
    // A version names the /27 only when this control plane sent the server a set at it: one the
    // server holds from before a restore, or from no set of this control plane, may not name it,
    // and the agent would refuse the network (as PrivateNetworkSets.free counts versions).
    const vouched = new Map<string, boolean>();
    for (const row of rows) {
      const { namedVersion, node } = row.subnet;
      const held = node.privateNetworkVersion;
      const key = `${row.nodeId}:${held.toString()}`;
      if (namedVersion === null || held < namedVersion || vouched.has(key)) continue;
      vouched.set(key, await sentSet(this.database.client, row.organizationId, row.nodeId, held));
    }
    return new Map(
      rows.flatMap((row) => {
        const { node, namedVersion } = row.subnet;
        if (!row.allocationId || !node.wireguardIp) return [];
        return [
          [
            row.allocationId,
            {
              wireguardIp: node.wireguardIp,
              index: row.subnetIndex,
              host: row.host,
              named:
                namedVersion !== null &&
                node.privateNetworkVersion >= namedVersion &&
                vouched.get(`${row.nodeId}:${node.privateNetworkVersion.toString()}`) === true,
              givenAt: row.createdAt,
            },
          ],
        ];
      }),
    );
  }

  async zone(environmentId: string): Promise<string | undefined> {
    const row = await this.database.client.environment.findFirst({
      where: { id: environmentId },
      select: { name: true, project: { select: { slug: true } } },
    });
    return row ? zoneOf(row.name, row.project.slug) : undefined;
  }

  async environmentNetworks(
    organizationId: string,
    environmentId: string,
    applicationId: string,
  ): Promise<Map<string, EnvironmentOnServer>> {
    return (await this.networksIn(organizationId, environmentId))(applicationId);
  }

  async placements(organizationId: string, environmentId: string): Promise<PlacementReading> {
    const networks = await this.networksIn(organizationId, environmentId);
    return { networks, load: (await this.reservations(organizationId)).load };
  }

  /** How the environment stands on each server for one of its applications, from one reading. */
  private async networksIn(
    organizationId: string,
    environmentId: string,
  ): Promise<(applicationId: string) => Map<string, EnvironmentOnServer>> {
    const client = this.database.client;
    const [held, taken, placed] = await Promise.all([
      client.environmentSubnet.findMany({
        where: { organizationId, environmentId, releasedVersion: null },
        select: { nodeId: true, subnetIndex: true },
      }),
      // Every row holds its /27 until it is deleted, released or not.
      client.environmentSubnet.groupBy({
        by: ['nodeId'],
        where: { organizationId },
        _count: { _all: true },
      }),
      // Its applications' replicas, and its databases.
      client.allocation.findMany({
        where: {
          organizationId,
          state: 'placed',
          OR: [{ application: { environmentId } }, { database: { environmentId } }],
        },
        select: { id: true, nodeId: true, applicationId: true },
      }),
    ]);
    const [hosts, routed] = await Promise.all([
      held.length === 0
        ? Promise.resolve([])
        : client.containerAddress.groupBy({
            by: ['nodeId', 'subnetIndex'],
            where: {
              organizationId,
              OR: held.map((row) => ({ nodeId: row.nodeId, subnetIndex: row.subnetIndex })),
            },
            _count: { _all: true },
          }),
      placed.length === 0
        ? Promise.resolve([])
        : client.containerAddress.findMany({
            where: {
              organizationId,
              releasedVersion: null,
              allocationId: { in: placed.map((row) => row.id) },
            },
            select: { allocationId: true },
          }),
    ]);
    const withAddress = new Set(routed.map((row) => row.allocationId));
    const onPlain = placed.filter((row) => !withAddress.has(row.id));
    const used = new Map(
      hosts.map((row) => [`${row.nodeId}:${String(row.subnetIndex)}`, row._count._all]),
    );
    const subnets = new Map(held.map((row) => [row.nodeId, row.subnetIndex]));
    const full = new Set(
      taken.filter((row) => row._count._all >= ENVIRONMENT_SUBNETS).map((row) => row.nodeId),
    );
    return (applicationId) => {
      // Its own replicas are never its neighbours.
      const plain = new Set(
        onPlain.filter((row) => row.applicationId !== applicationId).map((row) => row.nodeId),
      );
      const nodeIds = new Set([...subnets.keys(), ...plain, ...full]);
      return new Map(
        [...nodeIds].map((nodeId) => {
          const index = subnets.get(nodeId);
          return [
            nodeId,
            {
              ...(index === undefined
                ? {}
                : { subnet: { index, usedHosts: used.get(`${nodeId}:${String(index)}`) ?? 0 } }),
              plainNeighbour: plain.has(nodeId),
              subnetLeft: !full.has(nodeId),
            },
          ];
        }),
      );
    };
  }

  async application(applicationId: string): Promise<PipelineApplication | undefined> {
    const row = await this.database.client.application.findFirst({
      where: { id: applicationId },
      select: {
        id: true,
        organizationId: true,
        projectId: true,
        environmentId: true,
        name: true,
        installationId: true,
        repositoryId: true,
      },
    });
    if (!row) return undefined;
    const { installationId, repositoryId, ...application } = row;
    return {
      ...application,
      // A Git application's repository, as GitHub identifies it: a build fetches it (ADR 0030).
      repository:
        installationId !== null && repositoryId !== null
          ? { installationId: Number(installationId), repositoryId: Number(repositoryId) }
          : null,
    };
  }

  async lockPlacement(organizationId: string): Promise<void> {
    // A transaction-level advisory lock: PostgreSQL releases it on commit and on rollback. A hash
    // collision would only make two organizations wait for each other.
    const hash = createHash('sha256').update(`shipkeep:placement:${organizationId}`).digest('hex');
    const lock = BigInt.asIntN(64, BigInt(`0x${hash.slice(0, 16)}`));
    await this.database.client.$queryRaw`SELECT pg_advisory_xact_lock(${lock})::text`;
  }

  async load(organizationId: string, replacing?: ReplacingRelease): Promise<Map<string, NodeLoad>> {
    const { running, load } = await this.reservations(organizationId);
    return replacing && !running.has(replacing.applicationId)
      ? withLastServers(load(replacing), await this.lastServers(replacing.applicationId))
      : load(replacing);
  }

  /** What is reserved on each server, and the applications that have a replica somewhere. */
  private async reservations(organizationId: string): Promise<{
    readonly running: ReadonlySet<string | null>;
    readonly load: PlacementReading['load'];
  }> {
    // One query, so the replaced replicas and the load come from the same snapshot.
    const rows = await this.database.client.allocation.findMany({
      // A database's container beside another one, or on its way out, takes its room too.
      where: { organizationId, state: { not: 'stopped' } },
      select: {
        nodeId: true,
        applicationId: true,
        releaseId: true,
        cpuMillis: true,
        memoryBytes: true,
        release: { select: { config: true } },
      },
    });
    const restores = await this.database.client.restore.findMany({
      where: { organizationId, endedAt: null },
      select: { volumeId: true },
    });
    const filling = new Set(restores.map(({ volumeId }) => volumeId));
    // What a restore test makes on its server, until nothing of it is left there.
    const tests = await this.database.client.restoreTest.findMany({
      where: { organizationId, clearedAt: null },
      select: { nodeId: true, cpuMillis: true, memoryBytes: true, diskBytes: true },
    });
    const volumes = await this.database.client.volume.findMany({
      where: { organizationId },
      select: {
        id: true,
        nodeId: true,
        sizeBytes: true,
        usedBytes: true,
        applicationId: true,
        name: true,
        detachedAt: true,
      },
    });
    const replicas = rows.map(({ release, ...row }) => ({
      ...row,
      memoryBytes: Number(row.memoryBytes),
      config: release ? (release.config as unknown as ShipkeepConfig) : null,
    }));
    const reserved = [
      ...replicas,
      ...tests.map(({ nodeId, cpuMillis, memoryBytes }) => ({
        nodeId,
        cpuMillis,
        memoryBytes: Number(memoryBytes),
        applicationId: null,
        releaseId: null,
      })),
    ];
    const stored = [
      ...volumes.map(({ id, sizeBytes, usedBytes, ...volume }) => ({
        ...volume,
        filling: filling.has(id),
        sizeBytes: Number(sizeBytes),
        usedBytes: usedBytes === null ? null : Number(usedBytes),
      })),
      ...tests.map(({ nodeId, diskBytes }) => ({
        nodeId,
        sizeBytes: Number(diskBytes),
        usedBytes: null,
        applicationId: null,
        detachedAt: null,
      })),
    ];
    return {
      running: new Set(rows.map(({ applicationId }) => applicationId)),
      load: (replacing, replaced) => {
        const left = reserved.filter(({ applicationId: id }) => id === null || !replaced?.has(id));
        return withVolumes(nodeLoads(left, replacing), [
          ...stored,
          ...unrecordedVolumes(replicas, volumes, replacing?.applicationId),
        ]);
      },
    };
  }

  /** The nodes of the release that served last: none for an application that never did. */
  private async lastServers(applicationId: string): Promise<string[]> {
    const last = await this.database.client.deployment.findFirst({
      where: { applicationId, state: 'succeeded' },
      orderBy: [{ finishedAt: 'desc' }, { id: 'desc' }],
      select: { releaseId: true },
    });
    if (!last) return [];
    const placed = await this.database.client.allocation.findMany({
      where: { applicationId, releaseId: last.releaseId },
      select: { nodeId: true },
      distinct: ['nodeId'],
    });
    return placed.map(({ nodeId }) => nodeId);
  }
}

/**
 * An action row as the planner sees it. Results are proto JSON, which omits default values: a
 * release task without `exitCode` exited 0, and a health check without `healthy` was unhealthy.
 */
/** The final states that are not a success: the ones a reason explains. */
const UNSUCCESSFUL: ReadonlySet<string> = new Set(['failed', 'compensated']);

export function outcome(row: {
  state: string;
  result: unknown;
  error: string | null;
  completedAt?: Date | null;
}): StepOutcome {
  const state = STEP_STATES.find((candidate) => candidate === row.state) ?? 'failed';
  const result =
    typeof row.result === 'object' && row.result !== null
      ? (row.result as Record<string, unknown>)
      : {};
  const nested = (name: string): Record<string, unknown> | undefined => {
    const value = result[name];
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  };
  const health = nested('healthCheck');
  const task = nested('releaseTask');
  const built = nested('buildImage');
  const digest = built?.['imageDigest'];
  return {
    state,
    // A code, never the text: an action that did not end well has a reason, the others none.
    reason: UNSUCCESSFUL.has(state) ? actionReason(row.error) : null,
    ...(row.completedAt ? { endedAt: row.completedAt } : {}),
    ...(typeof result['containerId'] === 'string' ? { containerId: result['containerId'] } : {}),
    ...(health ? { healthy: health['healthy'] === true } : {}),
    ...(task ? { exitCode: typeof task['exitCode'] === 'number' ? task['exitCode'] : 0 } : {}),
    // Only a digest the agent could have answered: the release pins it.
    ...(typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest)
      ? { imageDigest: digest }
      : {}),
    ...sentArchive(nested('transfer')),
    ...counted(nested('transfer')?.['tables']),
  };
}

/** A 32-bit number in the JSON form of a message, or nothing. */
function counted(tables: unknown): { tables: number } | undefined {
  return typeof tables === 'number' && Number.isInteger(tables) && tables >= 0 && tables < 2 ** 32
    ? { tables }
    : undefined;
}

/** Only one that can be: a backup is completed with these numbers, or not at all. */
function sentArchive(
  transfer: Record<string, unknown> | undefined,
): { transfer: NonNullable<StepOutcome['transfer']> } | undefined {
  if (!transfer) return undefined;
  const { sizeBytes, sha256, parts } = transfer;
  // 64-bit integers are text in the JSON form of a message.
  const size = typeof sizeBytes === 'string' && /^[1-9][0-9]{0,15}$/.test(sizeBytes);
  if (!size || !Number.isSafeInteger(Number(sizeBytes))) return undefined;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return undefined;
  if (typeof parts !== 'number' || !Number.isInteger(parts) || parts < 1 || parts > 10_000)
    return undefined;
  return { transfer: { sizeBytes: Number(sizeBytes), sha256, parts } };
}

function record<T>(value: unknown, keep: (entry: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const [key, entry] of Object.entries(value)) {
    const kept = keep(entry);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}
