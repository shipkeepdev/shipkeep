import { Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import { type Node, Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { JoinTokenStore, MeshStore, NodeStore, WireGuardStore } from '../application/ports';
import { CONTROL_PLANE_ROLES } from '../domain/control-plane-upgrade';
import type { JoinTokenRecord } from '../domain/join-token';
import type { NodeCertificateRecord, NodeFacts, NodeRecord, NodeStatus } from '../domain/node';
import type { NodeVolume } from '../domain/node-volumes';

import type {
  InstallationKeyKind,
  InstallationKeyStore,
  StoredInstallationKey,
} from './ca/installation-key-store';

@Injectable()
export class PrismaJoinTokenStore implements JoinTokenStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async insert(record: JoinTokenRecord): Promise<void> {
    await this.database.client.joinToken.create({ data: record });
  }

  async findByHash(tokenHash: string): Promise<JoinTokenRecord | undefined> {
    const row = await this.database.client.joinToken.findUnique({ where: { tokenHash } });
    return row ?? undefined;
  }

  async consume(id: string, nodeId: string, usedAt: Date): Promise<boolean> {
    // The `used_at IS NULL` condition makes the update atomic: only one caller can flip it. An
    // organization being deleted enrolls nothing (ADR 0037, section 8); the shared lock on its row
    // orders this with a deletion asked at the same time, which counts the servers under its lock.
    const count = await this.database.client.$executeRaw`
      UPDATE join_tokens AS t SET used_at = ${usedAt}, used_by_node_id = ${nodeId}::uuid
      WHERE t.id = ${id}::uuid AND t.used_at IS NULL
        AND EXISTS (SELECT 1 FROM organizations AS o
          WHERE o.id = t.organization_id AND o.purge_at IS NULL FOR SHARE)`;
    return count === 1;
  }

  async revoke(organizationId: string, id: string): Promise<boolean> {
    const { count } = await this.database.client.joinToken.deleteMany({
      where: { organizationId, id, usedAt: null },
    });
    return count === 1;
  }
}

@Injectable()
export class PrismaNodeStore implements NodeStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async insert(node: NodeRecord): Promise<void> {
    try {
      await this.createNode(node);
    } catch (error: unknown) {
      // Two enrollments racing for the same name: report the domain conflict, not a 500.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw nameTaken(node.name);
      throw error;
    }
  }

  private async createNode(node: NodeRecord): Promise<void> {
    await this.database.client.node.create({
      data: {
        id: node.id,
        organizationId: node.organizationId,
        name: node.name,
        status: node.status,
        labels: node.labels,
        facts: node.facts,
        publicAddresses: [...node.publicAddresses],
        leaseEpoch: node.leaseEpoch,
        createdAt: node.createdAt,
        lastHeartbeatAt: node.lastHeartbeatAt,
        wireguardIp: node.wireguardIp ?? null,
        wireguardPublicKey: node.wireguardPublicKey ?? null,
      },
    });
  }

  async findByName(organizationId: string, name: string): Promise<NodeRecord | undefined> {
    const row = await this.database.client.node.findFirst({
      where: { organizationId, name, status: { not: 'removed' } },
    });
    return row ? nodeRecord(row) : undefined;
  }

  async findByAddress(organizationId: string, address: string): Promise<NodeRecord | undefined> {
    const row = await this.database.client.node.findFirst({
      where: {
        organizationId,
        publicAddresses: { has: address },
        status: { not: 'removed' satisfies NodeStatus },
      },
    });
    return row ? nodeRecord(row) : undefined;
  }

  async findById(organizationId: string, id: string): Promise<NodeRecord | undefined> {
    const row = await this.database.client.node.findFirst({ where: { organizationId, id } });
    return row ? nodeRecord(row) : undefined;
  }

  async findControlPlane(organizationId: string): Promise<NodeRecord | undefined> {
    const row = await this.database.client.node.findFirst({
      where: {
        organizationId,
        status: { not: 'removed' },
        OR: CONTROL_PLANE_ROLES.map((role) => ({ facts: { path: ['role'], equals: role } })),
      },
      orderBy: { id: 'desc' },
    });
    return row ? nodeRecord(row) : undefined;
  }

  async remove(organizationId: string, id: string, now: Date): Promise<boolean> {
    // It keeps its WireGuard address: no other node gets it before every server of the organization
    // has applied a peer set without it (ADR 0033, #604).
    const result = await this.database.client.node.updateMany({
      where: { organizationId, id, status: { not: 'removed' } },
      // The domain of its applications is free for the server that replaces it.
      data: { status: 'removed', applicationDomain: null },
    });
    if (result.count !== 1) return false;
    await this.database.client.nodeCertificate.updateMany({
      where: { organizationId, nodeId: id, revokedAt: null },
      data: { revokedAt: now },
    });
    return true;
  }

  async volumes(organizationId: string, id: string): Promise<NodeVolume[]> {
    const { client } = this.database;
    const rows = await client.volume.findMany({
      where: { organizationId, nodeId: id },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, applicationId: true, databaseId: true },
    });
    if (!rows.length) return [];
    const owners = [
      ...(await client.application.findMany({
        where: { id: { in: rows.flatMap((row) => row.applicationId ?? []) } },
        select: { id: true, name: true },
      })),
      ...(await client.database.findMany({
        where: { id: { in: rows.flatMap((row) => row.databaseId ?? []) } },
        select: { id: true, name: true },
      })),
    ];
    const names = new Map(owners.map((owner) => [owner.id, owner.name]));
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      owner: names.get(row.applicationId ?? row.databaseId ?? '') ?? null,
    }));
  }

  async heartbeat(
    organizationId: string,
    id: string,
    expected: NodeStatus,
    next: NodeStatus,
    now: Date,
  ): Promise<boolean> {
    const result = await this.database.client.node.updateMany({
      where: { organizationId, id, status: expected },
      data: { status: next, lastHeartbeatAt: now },
    });
    return result.count === 1;
  }

  async updateFacts(organizationId: string, id: string, facts: NodeFacts): Promise<void> {
    await this.database.client.node.updateMany({
      where: { organizationId, id, status: { not: 'removed' } },
      data: { facts },
    });
  }

  async mergeFacts(organizationId: string, id: string, facts: NodeFacts): Promise<boolean> {
    // One statement: reading the facts first would write back those another report just replaced.
    const merged = JSON.stringify(facts);
    const count = await this.database.client.$executeRaw`
      UPDATE nodes SET facts = facts || ${merged}::jsonb
      WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid
        AND status <> 'removed' AND facts || ${merged}::jsonb <> facts`;
    return count === 1;
  }

  async setPeerListVersion(
    organizationId: string,
    id: string,
    version: bigint,
  ): Promise<{ readonly from: bigint } | undefined> {
    // Unchanged most of the time: a state report every 30 seconds writes nothing then.
    const node = await this.database.client.node.findFirst({
      where: { organizationId, id, status: { not: 'removed' } },
      select: { peerListVersion: true },
    });
    if (!node || node.peerListVersion === version) return undefined;
    // Compare-and-set: of two reports at once, one changes the version and says what it replaced.
    const written = await this.database.client.node.updateMany({
      where: {
        organizationId,
        id,
        status: { not: 'removed' },
        peerListVersion: node.peerListVersion,
      },
      data: { peerListVersion: version },
    });
    return written.count === 1 ? { from: node.peerListVersion } : undefined;
  }

  async setPrivateNetworkReport(
    organizationId: string,
    id: string,
    version: bigint,
    unready: string | null,
  ): Promise<{ readonly version: bigint; readonly unready: string | null } | undefined> {
    // Unchanged most of the time: a state report every 30 seconds writes nothing then.
    const node = await this.database.client.node.findFirst({
      where: { organizationId, id, status: { not: 'removed' } },
      select: { privateNetworkVersion: true, privateNetworkUnready: true },
    });
    if (!node || (node.privateNetworkVersion === version && node.privateNetworkUnready === unready))
      return undefined;
    // Compare-and-set: of two reports at once, one changes the node and says what it replaced.
    const written = await this.database.client.node.updateMany({
      where: {
        organizationId,
        id,
        status: { not: 'removed' },
        privateNetworkVersion: node.privateNetworkVersion,
        privateNetworkUnready: node.privateNetworkUnready,
      },
      data: { privateNetworkVersion: version, privateNetworkUnready: unready },
    });
    return written.count === 1
      ? { version: node.privateNetworkVersion, unready: node.privateNetworkUnready }
      : undefined;
  }

  async markDropped(organizationId: string, version: bigint): Promise<void> {
    await this.database.client.node.updateMany({
      where: {
        organizationId,
        status: 'removed',
        wireguardIp: { not: null },
        droppedVersion: null,
      },
      data: { droppedVersion: version },
    });
  }

  async setSeenEndpoint(
    organizationId: string,
    id: string,
    endpoint: string,
    at: Date,
  ): Promise<boolean> {
    const result = await this.database.client.node.updateMany({
      where: {
        organizationId,
        id,
        status: { not: 'removed' },
        OR: [{ seenEndpoint: null }, { seenEndpoint: { not: endpoint } }],
      },
      data: { seenEndpoint: endpoint, seenAt: at },
    });
    return result.count === 1;
  }

  async releaseWireGuard(organizationId: string, id: string, address: string): Promise<boolean> {
    const result = await this.database.client.node.updateMany({
      where: { organizationId, id, status: 'removed', wireguardIp: address },
      data: { wireguardIp: null, droppedVersion: null },
    });
    return result.count === 1;
  }

  async setWireGuard(
    organizationId: string,
    id: string,
    expected: string | null,
    publicKey: string,
    address: string,
  ): Promise<boolean> {
    const result = await this.database.client.node.updateMany({
      where: { organizationId, id, status: { not: 'removed' }, wireguardPublicKey: expected },
      data: { wireguardPublicKey: publicKey, wireguardIp: address },
    });
    return result.count === 1;
  }

  async rename(
    organizationId: string,
    id: string,
    expected: string,
    name: string,
  ): Promise<NodeRecord | undefined> {
    try {
      const result = await this.database.client.node.updateMany({
        where: { organizationId, id, status: { not: 'removed' }, name: expected },
        data: { name },
      });
      return result.count === 1 ? await this.findById(organizationId, id) : undefined;
    } catch (error: unknown) {
      // An enrollment that took the name meanwhile: it does not hold the names of the organization.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw nameTaken(name);
      throw error;
    }
  }

  async setPublicAddresses(
    organizationId: string,
    id: string,
    expected: readonly string[],
    addresses: readonly string[],
  ): Promise<NodeRecord | undefined> {
    const result = await this.database.client.node.updateMany({
      where: {
        organizationId,
        id,
        status: { not: 'removed' },
        publicAddresses: { equals: [...expected] },
      },
      data: { publicAddresses: [...addresses] },
    });
    return result.count === 1 ? this.findById(organizationId, id) : undefined;
  }

  async setApplicationDomain(
    organizationId: string,
    id: string,
    expected: string | null,
    domain: string | null,
  ): Promise<NodeRecord | undefined> {
    try {
      const result = await this.database.client.node.updateMany({
        where: {
          organizationId,
          id,
          status: { not: 'removed' },
          applicationDomain: expected,
        },
        data: { applicationDomain: domain },
      });
      return result.count === 1 ? await this.findById(organizationId, id) : undefined;
    } catch (error: unknown) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictError(
          'node_application_domain_taken',
          'Another server of the organization already uses this domain for its applications.',
        );
      throw error;
    }
  }

  list(organizationId: string, beforeId?: string): Promise<NodeRecord[]> {
    return this.page({ organizationId }, beforeId);
  }

  listPresent(organizationId: string, beforeId?: string): Promise<NodeRecord[]> {
    return this.page({ organizationId, status: { not: 'removed' } }, beforeId);
  }

  private async page(where: Prisma.NodeWhereInput, beforeId?: string): Promise<NodeRecord[]> {
    const rows = await this.database.client.node.findMany({
      where: { ...where, ...(beforeId ? { id: { lt: beforeId } } : {}) },
      orderBy: { id: 'desc' },
      take: 100,
    });
    return rows.map(nodeRecord);
  }

  async lockForAdmission(organizationId: string, id: string): Promise<boolean> {
    const rows = await this.database.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM nodes WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid
      FOR UPDATE`;
    return rows.length === 1;
  }

  async insertCertificate(certificate: NodeCertificateRecord): Promise<void> {
    await this.database.client.nodeCertificate.create({ data: certificate });
  }
}

function nameTaken(name: string): ConflictError {
  return new ConflictError('node_name_taken', `a node named ${name} already exists`, { name });
}

function nodeRecord(row: Node): NodeRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    status: row.status as NodeStatus,
    labels: row.labels as Record<string, string>,
    facts: row.facts as NodeFacts,
    publicAddresses: row.publicAddresses,
    applicationDomain: row.applicationDomain,
    leaseEpoch: row.leaseEpoch,
    createdAt: row.createdAt,
    lastHeartbeatAt: row.lastHeartbeatAt,
    wireguardIp: row.wireguardIp,
    wireguardPublicKey: row.wireguardPublicKey,
    peerListVersion: row.peerListVersion,
    droppedVersion: row.droppedVersion,
    seenEndpoint: row.seenEndpoint,
    privateNetworkVersion: row.privateNetworkVersion,
    privateNetworkUnready: row.privateNetworkUnready,
  };
}

/** Arbitrary keys of the transaction locks that serialize WireGuard allocations (ADR 0033). */
const WIREGUARD_RANGES_LOCK = 7_315_330;
const WIREGUARD_ADDRESSES_LOCK = 7_315_331;
const WIREGUARD_MESH_LOCK = 7_315_332;

@Injectable()
export class PrismaWireGuardStore implements WireGuardStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async lockRanges(): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${WIREGUARD_RANGES_LOCK}::int, 0)`;
  }

  async lockRangeOf(organizationId: string): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${WIREGUARD_RANGES_LOCK}::int, hashtext(${organizationId}))`;
  }

  async ranges(): Promise<string[]> {
    const rows = await this.database.client.wireguardRange.findMany({ select: { network: true } });
    return rows.map((row) => row.network);
  }

  async rangeOf(organizationId: string): Promise<string | undefined> {
    const row = await this.database.client.wireguardRange.findUnique({
      where: { organizationId },
      select: { network: true },
    });
    return row?.network;
  }

  async insertRange(
    organizationId: string,
    network: string,
    perOrganization: boolean,
  ): Promise<void> {
    await this.database.client.wireguardRange.create({
      data: { organizationId, network, perOrganization },
    });
  }

  async lockAddresses(organizationId: string): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${WIREGUARD_ADDRESSES_LOCK}::int, hashtext(${organizationId}))`;
  }

  async addresses(organizationId: string): Promise<string[]> {
    const rows = await this.database.client.node.findMany({
      where: { organizationId, wireguardIp: { not: null } },
      select: { wireguardIp: true },
    });
    return rows.flatMap((row) => (row.wireguardIp ? [row.wireguardIp] : []));
  }
}

@Injectable()
export class PrismaInstallationKeyStore implements InstallationKeyStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async find(kind: InstallationKeyKind): Promise<StoredInstallationKey | undefined> {
    const row = await this.database.client.installationKey.findUnique({ where: { kind } });
    if (!row) return undefined;
    return {
      kind,
      certificatePem: row.certificatePem,
      publicKeyPem: row.publicKeyPem,
      privateKeyEnc: Buffer.from(row.privateKeyEnc),
      notAfter: row.notAfter,
      createdAt: row.createdAt,
    };
  }

  async insert(key: StoredInstallationKey & { id: string }): Promise<void> {
    await this.database.client.installationKey.create({
      data: {
        id: key.id,
        kind: key.kind,
        certificatePem: key.certificatePem,
        publicKeyPem: key.publicKeyPem,
        privateKeyEnc: new Uint8Array(key.privateKeyEnc),
        notAfter: key.notAfter,
        createdAt: key.createdAt,
      },
    });
  }
}

@Injectable()
export class PrismaMeshStore implements MeshStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async current(organizationId: string): Promise<bigint> {
    const mesh = await this.database.client.wireguardMesh.findUnique({
      where: { organizationId },
      select: { version: true },
    });
    return mesh?.version ?? 0n;
  }

  async lock(organizationId: string): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${WIREGUARD_MESH_LOCK}::int, hashtext(${organizationId}))`;
  }

  async next(organizationId: string, above: bigint, floor: bigint): Promise<bigint> {
    // One statement takes the row's lock, so concurrent changes get distinct versions.
    const rows = await this.database.client.$queryRaw<{ version: bigint }[]>`
      INSERT INTO wireguard_meshes (organization_id, version)
      VALUES (${organizationId}::uuid, GREATEST(${above}::bigint + 1, ${floor}::bigint))
      ON CONFLICT (organization_id) DO UPDATE
        SET version = GREATEST(wireguard_meshes.version + 1, ${above}::bigint + 1, ${floor}::bigint),
          updated_at = now()
      RETURNING version`;
    const row = rows.at(0);
    if (!row) throw new Error('no WireGuard mesh version');
    return row.version;
  }
}
