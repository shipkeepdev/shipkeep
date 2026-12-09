import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { PrivateNetworkStore } from '../application/ports';
import type { HeldAddress, HeldSubnet, SetNode } from '../domain/private-network-set';

import { PRIVATE_ADDRESSES_LOCK } from './prisma-private-address.store';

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
        application: allocation?.application.name ?? null,
        serving: allocation?.state === 'placed' && allocation.observation?.state === 'running',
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
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
