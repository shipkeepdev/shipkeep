import { Injectable } from '@nestjs/common';
import { ConflictError } from '@shipkeep/domain';

import {
  Prisma,
  type PairingCandidate as CandidateRow,
  type ServerPairing as PairingRow,
} from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ServerPairingStore } from '../application/ports';
import type {
  CandidateFacts,
  CandidateState,
  PairingCandidate,
  PairingState,
  PairingStep,
  ServerPairing,
} from '../domain/server-pairing';

/** Arbitrary key of the transaction lock on the names of an organization's accepted servers. */
const PAIRING_NAMES_LOCK = 7_315_334;

/** The node that used the join token of a server, which says that the server joined. */
const NODE = { select: { usedByNodeId: true } } as const;

@Injectable()
export class PrismaServerPairingStore implements ServerPairingStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async findByReference(referenceHash: string): Promise<ServerPairing | undefined> {
    const row = await this.database.client.serverPairing.findUnique({ where: { referenceHash } });
    return row ? pairing(row) : undefined;
  }

  async findCandidateBySecret(secretHash: string): Promise<PairingCandidate | undefined> {
    // Outside a tenant, the join token of the row stays hidden: only `candidates` says the node.
    const row = await this.database.client.pairingCandidate.findUnique({ where: { secretHash } });
    return row ? candidate({ ...row, joinToken: null }) : undefined;
  }

  async insert(record: ServerPairing): Promise<void> {
    await this.database.client.serverPairing.create({
      data: { ...record, orderedAddresses: [...record.orderedAddresses] },
    });
  }

  async find(organizationId: string, id: string): Promise<ServerPairing | undefined> {
    const row = await this.database.client.serverPairing.findFirst({
      where: { organizationId, id },
    });
    return row ? pairing(row) : undefined;
  }

  async lock(organizationId: string, id: string): Promise<ServerPairing | undefined> {
    const held = await this.database.client.$queryRaw<unknown[]>`
      SELECT id FROM server_pairings
      WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid FOR UPDATE`;
    return held.length ? this.find(organizationId, id) : undefined;
  }

  async candidates(organizationId: string, pairingId: string): Promise<PairingCandidate[]> {
    const rows = await this.database.client.pairingCandidate.findMany({
      where: { organizationId, pairingId },
      orderBy: [{ presentedAt: 'asc' }, { id: 'asc' }],
      include: { joinToken: NODE },
    });
    return rows.map(candidate);
  }

  async addCandidate(record: Omit<PairingCandidate, 'nodeId'>): Promise<void> {
    try {
      await this.database.client.pairingCandidate.create({
        data: { ...record, facts: { ...record.facts } },
      });
    } catch (error: unknown) {
      // The same secret for two pairings: its server keeps one for each.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictError('pairing_secret_used', 'This secret was already presented.');
      throw error;
    }
  }

  async countWrongCode(organizationId: string, id: string): Promise<void> {
    await this.database.client.serverPairing.updateMany({
      where: { organizationId, id },
      data: { wrongCodes: { increment: 1 } },
    });
  }

  async confirm(
    accepted: Pick<PairingCandidate, 'id' | 'organizationId' | 'pairingId' | 'publicAddress'> & {
      readonly name: string;
    },
    expiresAt: Date,
  ): Promise<void> {
    const { id, organizationId, pairingId, name, publicAddress } = accepted;
    await this.database.client.pairingCandidate.updateMany({
      where: { organizationId, pairingId, id: { not: id } },
      data: { state: 'refused' },
    });
    await this.database.client.pairingCandidate.updateMany({
      where: { organizationId, pairingId, id },
      data: { state: 'confirmed', name, publicAddress },
    });
    await this.database.client.serverPairing.updateMany({
      where: { organizationId, id: pairingId },
      data: { state: 'confirmed', expiresAt },
    });
  }

  async end(organizationId: string, id: string): Promise<void> {
    await this.database.client.pairingCandidate.updateMany({
      where: { organizationId, pairingId: id },
      data: { state: 'refused', name: null, publicAddress: null, joinTokenId: null },
    });
    await this.database.client.serverPairing.updateMany({
      where: { organizationId, id },
      data: { state: 'ended' },
    });
  }

  async lockNames(organizationId: string): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${PAIRING_NAMES_LOCK}::int, hashtext(${organizationId}))`;
  }

  async progress(server: PairingCandidate, step: PairingStep, stopped: boolean): Promise<void> {
    await this.database.client.pairingCandidate.updateMany({
      where: { organizationId: server.organizationId, id: server.id },
      data: { step, stopped },
    });
  }

  async giveToken(server: PairingCandidate, joinTokenId: string): Promise<void> {
    await this.database.client.pairingCandidate.updateMany({
      where: { organizationId: server.organizationId, id: server.id, state: 'confirmed' },
      data: { joinTokenId },
    });
  }

  async byToken(
    organizationId: string,
    joinTokenId: string,
  ): Promise<PairingCandidate | undefined> {
    const row = await this.database.client.pairingCandidate.findFirst({
      where: { organizationId, joinTokenId },
      include: { joinToken: NODE },
    });
    return row ? candidate(row) : undefined;
  }

  async nameAwaited(
    organizationId: string,
    name: string,
    now: Date,
    except: string | null,
  ): Promise<boolean> {
    const ordered = await this.database.client.serverPairing.count({
      where: {
        organizationId,
        orderedName: name,
        state: 'open',
        expiresAt: { gt: now },
        ...(except === null ? {} : { id: { not: except } }),
      },
    });
    if (ordered > 0) return true;
    const awaited = await this.database.client.pairingCandidate.count({
      where: {
        organizationId,
        name,
        state: 'confirmed',
        pairing: { expiresAt: { gt: now } },
        OR: [{ joinTokenId: null }, { joinToken: { usedByNodeId: null } }],
      },
    });
    return awaited > 0;
  }

  async expect(
    organizationId: string,
    pairingId: string,
    addresses: readonly string[],
  ): Promise<void> {
    await this.database.client.serverPairing.updateMany({
      where: { organizationId, id: pairingId, orderedName: { not: null } },
      data: { orderedAddresses: [...addresses] },
    });
  }

  async deleteOver(organizationId: string, before: Date): Promise<void> {
    await this.database.client.serverPairing.deleteMany({
      where: { organizationId, expiresAt: { lte: before } },
    });
  }
}

// The database constrains both states, and `candidateFacts` checked the facts before they were kept.
function pairing(row: PairingRow): ServerPairing {
  return { ...row, state: row.state as PairingState };
}
function candidate({
  joinToken,
  ...row
}: CandidateRow & { joinToken: { usedByNodeId: string | null } | null }): PairingCandidate {
  return {
    ...row,
    step: row.step as PairingStep | null,
    nodeId: joinToken?.usedByNodeId ?? null,
    state: row.state as CandidateState,
    facts: row.facts as unknown as CandidateFacts,
  };
}
