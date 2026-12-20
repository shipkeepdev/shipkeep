import { Injectable } from '@nestjs/common';
import type { ActionKind } from '@shipkeep/proto-ts';

import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import type { AgentAction, Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { AgentActionStore } from '../application/ports';
import type {
  AgentActionChange,
  AgentActionEntry,
  AgentActionRecord,
  AgentActionState,
} from '../domain/agent-action';
import type { ControlPlaneUpgradeAction } from '../domain/control-plane-upgrade';

const UNFINISHED = ['queued', 'pending', 'running', 'compensating'];
/**
 * How long an action that expired is still delivered, so that an agent which holds it unfinished
 * in its journal undoes it and says how it ended (issue #484). Agents never start an action past its
 * deadline.
 */
const RECOVERY_WINDOW_MS = 24 * 3600_000;
/** What an agent answers for an overdue action its journal never recorded: nothing ran. */
const NEVER_RAN = 'action deadline exceeded';

/** Payloads are encrypted per organization and bound to the action id (SPEC 9). */
@Injectable()
export class PrismaAgentActionStore implements AgentActionStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async insert(record: AgentActionRecord): Promise<boolean> {
    const { payload, result, ...columns } = record;
    const payloadEnc = await this.envelope.encryptFor(
      scope(record.organizationId),
      purpose(record.id),
      Buffer.from(payload),
    );
    const inserted = await this.database.client.agentAction.createMany({
      data: {
        ...columns,
        payloadEnc: new Uint8Array(payloadEnc),
        ...(result === null ? {} : { result: result }),
      },
      skipDuplicates: true,
    });
    return inserted.count === 1;
  }

  async lockByKey(
    organizationId: string,
    idempotencyKey: string,
  ): Promise<AgentActionRecord | undefined> {
    const rows = await this.database.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM agent_actions
      WHERE organization_id = ${organizationId}::uuid AND idempotency_key = ${idempotencyKey}
      ORDER BY id LIMIT 1 FOR UPDATE`;
    const id = rows.at(0)?.id;
    if (id === undefined) return undefined;
    const row = await this.database.client.agentAction.findUnique({ where: { id } });
    return row ? this.record(row) : undefined;
  }

  async replacePayload(organizationId: string, id: string, payload: Uint8Array): Promise<void> {
    const payloadEnc = await this.envelope.encryptFor(
      scope(organizationId),
      purpose(id),
      Buffer.from(payload),
    );
    await this.database.client.agentAction.updateMany({
      where: { id, organizationId },
      data: { payloadEnc: new Uint8Array(payloadEnc) },
    });
  }

  async requestCancel(
    organizationId: string,
    id: string,
    kinds: readonly ActionKind[],
    now: Date,
  ): Promise<void> {
    await this.database.client.agentAction.updateMany({
      where: {
        id,
        organizationId,
        kind: { in: [...kinds] },
        state: { in: UNFINISHED },
        cancelRequestedAt: null,
      },
      data: { cancelRequestedAt: now },
    });
  }

  async givenUp(organizationId: string, nodeId: string): Promise<string[]> {
    const rows = await this.database.client.agentAction.findMany({
      where: {
        organizationId,
        nodeId,
        state: { in: UNFINISHED },
        cancelRequestedAt: { not: null },
      },
      select: { id: true },
    });
    return rows.map(({ id }) => id);
  }

  async findByKey(
    organizationId: string,
    nodeId: string,
    idempotencyKey: string,
  ): Promise<AgentActionRecord | undefined> {
    const row = await this.database.client.agentAction.findFirst({
      where: { organizationId, nodeId, idempotencyKey },
    });
    return row ? this.record(row) : undefined;
  }

  async sentPeerSet(organizationId: string, nodeId: string, version: bigint): Promise<boolean> {
    // `wg:<version>:<node>` from a run, the same with `:<time>` from a Hello. Node ids have a
    // fixed length, so no other node's key starts with this one.
    const row = await this.database.client.agentAction.findFirst({
      where: {
        organizationId,
        nodeId,
        kind: 'configurePeers',
        idempotencyKey: { startsWith: `wg:${version.toString()}:${nodeId}` },
      },
      select: { id: true },
    });
    return row !== null;
  }

  async unfinishedKind(
    organizationId: string,
    nodeId: string,
    id: string,
    now: Date,
  ): Promise<string | undefined> {
    const found = await this.database.client.agentAction.findFirst({
      where: { organizationId, nodeId, id, state: { in: UNFINISHED }, deadline: { gt: now } },
      select: { kind: true },
    });
    return found?.kind;
  }

  async hasUnfinished(
    organizationId: string,
    nodeId: string,
    exceptId: string | null,
    now: Date,
  ): Promise<boolean> {
    const found = await this.database.client.agentAction.findFirst({
      where: {
        organizationId,
        nodeId,
        state: { in: UNFINISHED },
        deadline: { gt: now },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    return found !== null;
  }

  async unfinished(
    organizationId: string,
    nodeId: string,
    kinds: readonly ActionKind[],
    now: Date,
  ): Promise<AgentActionRecord[]> {
    const rows = await this.database.client.agentAction.findMany({
      where: {
        organizationId,
        nodeId,
        kind: { in: [...kinds] },
        state: { in: UNFINISHED },
        deadline: { gt: now },
      },
    });
    return Promise.all(rows.map((row) => this.record(row)));
  }

  async deliverable(
    organizationId: string,
    nodeId: string,
    now: Date,
  ): Promise<AgentActionRecord[]> {
    const rows = await this.database.client.agentAction.findMany({
      where: {
        organizationId,
        nodeId,
        OR: [
          { state: { in: UNFINISHED }, deadline: { gt: now } },
          // Expired, and the agent has not said how it ended: delivered for recovery only. Setting
          // a database's logins has nothing to undo, nor has a restore, and their secrets are gone
          // by then.
          {
            state: 'expired',
            error: null,
            kind: { notIn: ['configureDatabase', 'restoreDatabase', 'restoreVolume'] },
            deadline: { gt: new Date(now.getTime() - RECOVERY_WINDOW_MS) },
          },
        ],
      },
      orderBy: { id: 'asc' },
      take: 100,
    });
    return Promise.all(rows.map((row) => this.record(row)));
  }

  async latestControlPlaneUpgrade(
    organizationId: string,
    nodeId: string,
  ): Promise<ControlPlaneUpgradeAction | undefined> {
    const row = await this.database.client.agentAction.findFirst({
      // The key's prefix finds it by the node's index of keys, whatever else the node did.
      where: {
        organizationId,
        nodeId,
        kind: 'upgradeControlPlane',
        idempotencyKey: { startsWith: 'cp:' },
      },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        idempotencyKey: true,
        state: true,
        error: true,
        deadline: true,
        createdAt: true,
        completedAt: true,
      },
    });
    return row ? { ...row, state: row.state as AgentActionState } : undefined;
  }

  async expire(organizationId: string, nodeId: string, now: Date): Promise<AgentActionRecord[]> {
    const rows = await this.database.client.agentAction.findMany({
      where: { organizationId, nodeId, state: { in: UNFINISHED }, deadline: { lte: now } },
      take: 100,
    });
    const expired: AgentActionRecord[] = [];
    for (const row of rows) {
      const updated = await this.database.client.agentAction.updateMany({
        where: { id: row.id, organizationId, state: { in: UNFINISHED } },
        data: { state: 'expired', updatedAt: now, completedAt: now },
      });
      if (updated.count === 1)
        expired.push({ ...(await this.record(row)), state: 'expired', completedAt: now });
    }
    return expired;
  }

  async apply(
    organizationId: string,
    nodeId: string,
    id: string,
    change: AgentActionChange,
  ): Promise<AgentActionRecord | undefined> {
    const terminal = !UNFINISHED.includes(change.state);
    if (terminal && (await this.settleExpired(organizationId, nodeId, id, change)))
      return this.find(organizationId, nodeId, id);
    const updated = await this.database.client.agentAction.updateMany({
      where: { id, organizationId, nodeId, state: { in: UNFINISHED } },
      data: {
        state: change.state,
        step: change.step,
        attempts: change.attempts,
        error: change.error,
        updatedAt: change.at,
        ...(change.result === null ? {} : { result: change.result }),
        ...(terminal ? { completedAt: change.at } : {}),
      },
    });
    if (updated.count !== 1) return undefined;
    return this.find(organizationId, nodeId, id);
  }

  /**
   * The agent's final word on an action the control plane expired (issue #484): how it ended once
   * undone, or that it never ran, which keeps it expired and ends its recovery. True when it
   * changed the state, which then is a terminal transition of its own.
   */
  private async settleExpired(
    organizationId: string,
    nodeId: string,
    id: string,
    change: AgentActionChange,
  ): Promise<boolean> {
    const expired = { id, organizationId, nodeId, state: 'expired', error: null };
    if (change.state === 'failed' && change.error === NEVER_RAN) {
      await this.database.client.agentAction.updateMany({
        where: expired,
        data: { error: NEVER_RAN, updatedAt: change.at },
      });
      return false;
    }
    const updated = await this.database.client.agentAction.updateMany({
      where: expired,
      data: {
        state: change.state,
        step: change.step,
        attempts: change.attempts,
        error: change.error,
        updatedAt: change.at,
        completedAt: change.at,
        ...(change.result === null ? {} : { result: change.result }),
      },
    });
    return updated.count === 1;
  }

  private async find(
    organizationId: string,
    nodeId: string,
    id: string,
  ): Promise<AgentActionRecord | undefined> {
    const row = await this.database.client.agentAction.findFirst({
      where: { id, organizationId, nodeId },
    });
    return row ? this.record(row) : undefined;
  }

  async forApplication(
    organizationId: string,
    applicationId: string,
    beforeId: string | undefined,
    limit: number,
  ): Promise<AgentActionEntry[]> {
    // The encrypted payload is never selected, let alone decrypted, for a history read.
    const rows = await this.database.client.agentAction.findMany({
      where: { organizationId, applicationId, ...(beforeId ? { id: { lt: beforeId } } : {}) },
      orderBy: { id: 'desc' },
      take: limit,
      select: HISTORY,
    });
    return rows.map(entry);
  }

  async forDeployment(
    organizationId: string,
    deploymentId: string,
    limit: number,
  ): Promise<AgentActionEntry[]> {
    const rows = await this.database.client.agentAction.findMany({
      where: { organizationId, deploymentId },
      orderBy: { id: 'asc' },
      take: limit,
      select: HISTORY,
    });
    return rows.map(entry);
  }

  private async record(row: AgentAction): Promise<AgentActionRecord> {
    const payload = await this.envelope.decryptFor(
      scope(row.organizationId),
      purpose(row.id),
      Buffer.from(row.payloadEnc),
    );
    const { payloadEnc: _encrypted, cancelRequestedAt: _givenUp, ...columns } = row;
    return {
      ...columns,
      payload: new Uint8Array(payload),
      state: row.state as AgentActionState,
      result: row.result ?? null,
    };
  }
}

function scope(organizationId: string): string {
  return `organization:${organizationId}`;
}
function purpose(id: string): string {
  return `agent_action:${id}`;
}

/** What a history read selects: never the encrypted payload. */
const HISTORY = {
  id: true,
  nodeId: true,
  kind: true,
  state: true,
  step: true,
  attempts: true,
  result: true,
  error: true,
  applicationId: true,
  deploymentId: true,
  createdAt: true,
  updatedAt: true,
  completedAt: true,
  node: { select: { name: true } },
} as const;

function entry({
  node,
  ...row
}: Prisma.AgentActionGetPayload<{ select: typeof HISTORY }>): AgentActionEntry {
  return {
    ...row,
    nodeName: node.name,
    state: row.state as AgentActionState,
    result: row.result ?? null,
  };
}
