import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { PRIVATE_ADDRESSES_LOCK } from '../../../platform/prisma/private-addresses-lock';
import type { PrivateNetworkStore } from '../application/ports';
import type {
  AddressKey,
  HeldAddress,
  HeldSubnet,
  SetNode,
  SubnetKey,
} from '../domain/private-network-set';
import { keepsNames } from '../domain/private-network-set';

/** States of an action that may still reach its agent (the fleet's action store). */
const UNFINISHED = ['queued', 'pending', 'running', 'compensating'];

/** No organization has more nodes than this that are not removed. */
const MAX_NODES = 1000;

@Injectable()
export class PrismaPrivateNetworkStore implements PrivateNetworkStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async lock(organizationId: string): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${PRIVATE_ADDRESSES_LOCK}::int, hashtext(${organizationId}))`;
  }

  async current(organizationId: string): Promise<{ version: bigint; digest: string | null }> {
    const row = await this.database.client.privateNetwork.findUnique({
      where: { organizationId },
      select: { version: true, setsDigest: true },
    });
    return { version: row?.version ?? 0n, digest: row?.setsDigest ?? null };
  }

  async next(
    organizationId: string,
    above: bigint,
    floor: bigint,
    digest: string,
  ): Promise<bigint> {
    // One statement takes the row's lock, so concurrent runs get distinct versions.
    const rows = await this.database.client.$queryRaw<{ version: bigint }[]>`
      INSERT INTO private_networks (organization_id, version, sets_digest)
      VALUES (${organizationId}::uuid, GREATEST(${above}::bigint + 1, ${floor}::bigint), ${digest})
      ON CONFLICT (organization_id) DO UPDATE
        SET version = GREATEST(private_networks.version + 1, ${above}::bigint + 1, ${floor}::bigint),
          sets_digest = ${digest},
          updated_at = now()
      RETURNING version`;
    const row = rows.at(0);
    if (!row) throw new Error('no private network version');
    return row.version;
  }

  async nodes(organizationId: string): Promise<SetNode[]> {
    const rows = await this.database.client.node.findMany({
      where: { organizationId, status: { not: 'removed' } },
      select: {
        id: true,
        facts: true,
        wireguardIp: true,
        wireguardPublicKey: true,
        privateNetworkVersion: true,
      },
      orderBy: { id: 'asc' },
      take: MAX_NODES,
    });
    return rows.map((row) => {
      const facts = record(row.facts);
      return {
        id: row.id,
        role: facts['role'],
        wireguardIp: row.wireguardIp,
        wireguardPublicKey: row.wireguardPublicKey,
        agentVersion: facts['agent_version'],
        held: row.privateNetworkVersion,
      };
    });
  }

  async subnets(organizationId: string): Promise<HeldSubnet[]> {
    const rows = await this.database.client.environmentSubnet.findMany({
      where: { organizationId, releasedVersion: null, environmentId: { not: null } },
      select: { nodeId: true, subnetIndex: true, environmentId: true },
    });
    const ids = [...new Set(rows.flatMap((row) => row.environmentId ?? []))];
    const environments = await this.database.client.environment.findMany({
      where: { organizationId, id: { in: ids } },
      select: { id: true, name: true, project: { select: { slug: true } } },
    });
    const byId = new Map(environments.map((environment) => [environment.id, environment]));
    return rows.flatMap((row) => {
      const environment = row.environmentId ? byId.get(row.environmentId) : undefined;
      return environment
        ? [
            {
              nodeId: row.nodeId,
              index: row.subnetIndex,
              environmentId: environment.id,
              environmentName: environment.name,
              projectSlug: environment.project.slug,
            },
          ]
        : [];
    });
  }

  async addresses(organizationId: string): Promise<HeldAddress[]> {
    const rows = await this.database.client.containerAddress.findMany({
      where: { organizationId, releasedVersion: null },
      select: { nodeId: true, subnetIndex: true, host: true, allocationId: true },
    });
    const ids = rows.flatMap((row) => row.allocationId ?? []);
    const allocations = await this.database.client.allocation.findMany({
      where: { organizationId, id: { in: ids } },
      select: {
        id: true,
        state: true,
        application: { select: { name: true } },
        database: { select: { name: true } },
        observation: { select: { state: true } },
      },
    });
    const byId = new Map(allocations.map((allocation) => [allocation.id, allocation]));
    return rows.map((row) => {
      const allocation = row.allocationId ? byId.get(row.allocationId) : undefined;
      return {
        nodeId: row.nodeId,
        index: row.subnetIndex,
        host: row.host,
        name: (allocation?.application ?? allocation?.database)?.name ?? null,
        // One beside the placed container keeps its address, without the name.
        placed: allocation !== undefined && allocation.state !== 'stopped',
        serving: allocation?.state === 'placed' && keepsNames(allocation.observation?.state),
      };
    });
  }

  async waiting(organizationId: string, nodeId: string, now: Date): Promise<boolean> {
    const row = await this.database.client.agentAction.findFirst({
      where: {
        organizationId,
        nodeId,
        kind: 'configurePrivateNetwork',
        state: { in: UNFINISHED },
        deadline: { gt: now },
      },
      select: { id: true },
    });
    return row !== null;
  }

  async orphanSubnets(organizationId: string): Promise<SubnetKey[]> {
    const rows = await this.database.client.environmentSubnet.findMany({
      where: { organizationId, releasedVersion: null, environmentId: null },
      select: { nodeId: true, subnetIndex: true },
    });
    return rows.map((row) => ({ nodeId: row.nodeId, index: row.subnetIndex }));
  }

  async placed(organizationId: string): Promise<{ nodeId: string; environmentId: string }[]> {
    const rows = await this.database.client.$queryRaw<
      { node_id: string; environment_id: string }[]
    >`
      SELECT DISTINCT a.node_id, coalesce(ap.environment_id, d.environment_id) AS environment_id
      FROM allocations a
      LEFT JOIN applications ap ON ap.id = a.application_id
      LEFT JOIN databases d ON d.id = a.database_id
      WHERE a.organization_id = ${organizationId}::uuid AND a.state <> 'stopped'`;
    return rows.map((row) => ({ nodeId: row.node_id, environmentId: row.environment_id }));
  }

  async release(
    organizationId: string,
    version: bigint,
    rows: { subnets: readonly SubnetKey[]; addresses: readonly AddressKey[] },
  ): Promise<void> {
    for (const row of rows.addresses)
      await this.database.client.containerAddress.updateMany({
        where: {
          organizationId,
          nodeId: row.nodeId,
          subnetIndex: row.index,
          host: row.host,
          releasedVersion: null,
        },
        data: { releasedVersion: version },
      });
    for (const row of rows.subnets)
      await this.database.client.environmentSubnet.updateMany({
        where: {
          organizationId,
          nodeId: row.nodeId,
          subnetIndex: row.index,
          releasedVersion: null,
        },
        data: { releasedVersion: version },
      });
  }

  async free(
    organizationId: string,
    upTo: bigint,
  ): Promise<{ subnets: SubnetKey[]; addresses: AddressKey[] }> {
    const addresses = await this.database.client.$queryRaw<
      { node_id: string; subnet_index: number; host: number }[]
    >`
      DELETE FROM container_addresses
      WHERE organization_id = ${organizationId}::uuid AND released_version <= ${upTo}::bigint
      RETURNING node_id, subnet_index, host`;
    // A /27 goes once none of its addresses is left, released or not: the foreign key refuses it
    // otherwise.
    const subnets = await this.database.client.$queryRaw<
      { node_id: string; subnet_index: number }[]
    >`
      DELETE FROM environment_subnets s
      WHERE s.organization_id = ${organizationId}::uuid AND s.released_version <= ${upTo}::bigint
        AND NOT EXISTS (
          SELECT 1 FROM container_addresses c
          WHERE c.node_id = s.node_id AND c.subnet_index = s.subnet_index
        )
      RETURNING node_id, subnet_index`;
    return {
      subnets: subnets.map((row) => ({ nodeId: row.node_id, index: row.subnet_index })),
      addresses: addresses.map((row) => ({
        nodeId: row.node_id,
        index: row.subnet_index,
        host: row.host,
      })),
    };
  }

  sent(organizationId: string, nodeId: string, version: bigint): Promise<boolean> {
    return sentSet(this.database.client, organizationId, nodeId, version);
  }

  async attempts(
    organizationId: string,
    nodeId: string,
    version: bigint,
  ): Promise<{ count: number; lastUnapplied: boolean }> {
    const rows = await this.database.client.agentAction.findMany({
      where: {
        organizationId,
        nodeId,
        kind: 'configurePrivateNetwork',
        idempotencyKey: { startsWith: `pn:${version.toString()}:${nodeId}` },
      },
      select: { state: true },
      orderBy: { id: 'desc' },
      take: 10,
    });
    return { count: rows.length, lastUnapplied: UNAPPLIED.has(rows.at(0)?.state ?? '') };
  }

  async named(
    organizationId: string,
    version: bigint,
    subnets: readonly SubnetKey[],
  ): Promise<void> {
    if (subnets.length === 0) return;
    await this.database.client.$executeRaw`
      UPDATE environment_subnets SET named_version = ${version}::bigint
      WHERE organization_id = ${organizationId}::uuid AND named_version IS NULL
        AND released_version IS NULL
        AND (node_id, subnet_index) IN (
          SELECT * FROM unnest(${subnets.map((row) => row.nodeId)}::uuid[], ${subnets.map((row) => row.index)}::smallint[])
        )`;
  }
}

const UNAPPLIED = new Set(['failed', 'cancelled', 'compensated', 'expired']);

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Whether this control plane queued the server a private network set at this version. `pn:<version>:<node>`
 * from a run, the same with `:<time>` from a Hello. Node ids have a fixed length, so no other
 * node's key starts with this one.
 */
export async function sentSet(
  client: PrismaUnitOfWork['client'],
  organizationId: string,
  nodeId: string,
  version: bigint,
): Promise<boolean> {
  const row = await client.agentAction.findFirst({
    where: {
      organizationId,
      nodeId,
      kind: 'configurePrivateNetwork',
      idempotencyKey: { startsWith: `pn:${version.toString()}:${nodeId}` },
    },
    select: { id: true },
  });
  return row !== null;
}
