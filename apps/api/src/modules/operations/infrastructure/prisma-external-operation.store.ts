import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import type { Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ExternalOperationStore } from '../application/ports';
import {
  type ExternalOperation,
  type OperationKind,
  operationReplay,
  type OperationState,
} from '../domain/external-operation';

/** The state each end leaves from: an operation never moves back, nor ends twice. */
// An applied operation holds its result: it only ever completes, never ends unverified.
const LEAVES: Record<'completed' | 'abandoned' | 'unverified', OperationState[]> = {
  completed: ['applied'],
  abandoned: ['pending'],
  unverified: ['pending'],
};

@Injectable()
export class PrismaExternalOperationStore implements ExternalOperationStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  tenant<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    // Joins a transaction of the same organization already open.
    return this.database.runTenant(organizationId, work);
  }

  async insert(operation: {
    id: string;
    organizationId: string;
    kind: OperationKind;
    applicationId: string | null;
    intent: unknown;
    now: Date;
  }): Promise<void> {
    await this.database.client.externalOperation.create({
      data: {
        id: operation.id,
        organizationId: operation.organizationId,
        kind: operation.kind,
        applicationId: operation.applicationId,
        intent: operation.intent as Prisma.InputJsonValue,
        createdAt: operation.now,
        updatedAt: operation.now,
      },
    });
  }

  async find(organizationId: string, id: string): Promise<ExternalOperation | undefined> {
    const row = await this.database.client.externalOperation.findFirst({
      where: { organizationId, id },
    });
    if (!row) return undefined;
    return {
      id: row.id,
      organizationId: row.organizationId,
      kind: row.kind as OperationKind,
      applicationId: row.applicationId,
      intent: row.intent,
      state: row.state as OperationState,
      result: row.result,
      attempts: row.attempts,
      createdAt: row.createdAt,
    };
  }

  async lockKey(key: string): Promise<void> {
    // Until the transaction ends: a second request with the key waits, then finds the operation.
    const lock = BigInt.asIntN(
      64,
      BigInt(
        `0x${createHash('sha256').update(`shipkeep:operation-key:${key}`).digest('hex').slice(0, 16)}`,
      ),
    );
    await this.database.client.$queryRaw`SELECT pg_advisory_xact_lock(${lock})::text`;
  }

  async keyed(
    organizationId: string,
    key: string,
  ): Promise<{ id: string; request: string } | undefined> {
    // An abandoned or unverified operation frees its key: a retry is then a new request.
    const row = await this.database.client.externalOperation.findFirst({
      where: {
        organizationId,
        state: { notIn: ['abandoned', 'unverified'] },
        intent: { path: ['replay', 'key'], equals: key },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, intent: true },
    });
    const intent = row?.intent;
    const replay =
      intent && typeof intent === 'object' && !Array.isArray(intent)
        ? operationReplay(intent['replay'])
        : undefined;
    return row && replay?.key === key ? { id: row.id, request: replay.request } : undefined;
  }

  async claim(organizationId: string, id: string, now: Date, until: Date): Promise<boolean> {
    const updated = await this.database.client.externalOperation.updateMany({
      where: {
        organizationId,
        id,
        state: 'pending',
        OR: [{ claimedUntil: null }, { claimedUntil: { lte: now } }],
      },
      data: { attempts: { increment: 1 }, claimedUntil: until, updatedAt: now },
    });
    return updated.count === 1;
  }

  async applied(
    organizationId: string,
    id: string,
    result: unknown,
    now: Date,
    claim: Date,
  ): Promise<boolean> {
    const updated = await this.database.client.externalOperation.updateMany({
      where: { organizationId, id, state: 'pending', claimedUntil: claim },
      data: { state: 'applied', result: result as Prisma.InputJsonValue, updatedAt: now },
    });
    return updated.count === 1;
  }

  async release(organizationId: string, id: string, claim: Date): Promise<void> {
    // Only the attempt that holds the claim, and only while the change is not recorded.
    await this.database.client.externalOperation.updateMany({
      where: { organizationId, id, state: 'pending', claimedUntil: claim },
      data: { claimedUntil: null },
    });
  }

  async end(
    organizationId: string,
    id: string,
    state: 'completed' | 'abandoned' | 'unverified',
    now: Date,
    claim?: Date,
  ): Promise<boolean> {
    // The update takes the row's lock until the transaction ends: a second attempt to end it
    // waits, then finds it ended.
    const updated = await this.database.client.externalOperation.updateMany({
      where: {
        organizationId,
        id,
        state: { in: LEAVES[state] },
        ...(claim ? { claimedUntil: claim } : {}),
      },
      data: { state, endedAt: now, updatedAt: now },
    });
    return updated.count === 1;
  }

  async completedWith(
    organizationId: string,
    kind: OperationKind,
    result: unknown,
    except: string,
  ): Promise<string | undefined> {
    const row = await this.database.client.externalOperation.findFirst({
      where: {
        organizationId,
        kind,
        state: 'completed',
        id: { not: except },
        // jsonb equality: the same keys and values, whatever their order.
        result: { equals: result as Prisma.InputJsonValue },
      },
      orderBy: [{ endedAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    return row?.id;
  }

  async unfinished(organizationId: string, before: Date, limit: number): Promise<string[]> {
    const rows = await this.database.client.externalOperation.findMany({
      where: { organizationId, endedAt: null, updatedAt: { lt: before } },
      orderBy: { updatedAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async touch(organizationId: string, id: string, now: Date): Promise<void> {
    await this.database.client.externalOperation.updateMany({
      where: { organizationId, id, endedAt: null },
      data: { updatedAt: now },
    });
  }

  async prune(organizationId: string, before: Date): Promise<number> {
    const deleted = await this.database.client.externalOperation.deleteMany({
      where: { organizationId, endedAt: { lt: before } },
    });
    return deleted.count;
  }
}
