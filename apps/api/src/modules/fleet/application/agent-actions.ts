import { clone, create, fromBinary, toBinary, toJson } from '@bufbuild/protobuf';
import { Inject, Injectable } from '@nestjs/common';
import {
  type Actor,
  ConflictError,
  createEvent,
  InvalidInputError,
  isTenantId,
  NotFoundError,
  Secret,
} from '@shipkeep/domain';
import {
  ACTION_KINDS,
  type ActionKind,
  type ActionRequest,
  ActionRequestSchema,
  type ActionResult,
  ActionResult_ImageRemovalResult_Outcome as ImageRemoval,
  ActionResultSchema,
  type ActionUpdate,
  OperationState,
} from '@shipkeep/proto-ts';
import { v7 as uuidv7 } from 'uuid';

import { ValueDecryptionError } from '../../../platform/crypto/envelope';
import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';
import {
  type AgentActionRecord,
  type AgentActionState,
  type AgentActionView,
  actionView,
  IDEMPOTENCY_KEY,
  isOver,
  isTerminalAction,
  MAX_ACTION_LIFETIME_MS,
} from '../domain/agent-action';
import { nodeImageRemoved } from '../domain/events';
import { sanitizeFacts } from '../domain/node';
import { pinnedByDigest } from '../domain/node-images';
import type { NodeIdentity } from '../domain/node-identity';

import { holdsSecrets, withoutSecrets } from './action-secrets';
import { factsFromProto } from './node-facts';
import {
  AGENT_ACTION_STORE,
  type AgentActionStore,
  FLEET_TRANSACTION,
  type FleetTransaction,
  NODE_IMAGE_STORE,
  NODE_STORE,
  type NodeImageStore,
  type NodeStore,
} from './ports';

const STATES: Readonly<Partial<Record<OperationState, AgentActionState>>> = {
  [OperationState.PENDING]: 'pending',
  [OperationState.RUNNING]: 'running',
  [OperationState.SUCCEEDED]: 'succeeded',
  [OperationState.FAILED]: 'failed',
  [OperationState.CANCELLED]: 'cancelled',
  [OperationState.COMPENSATING]: 'compensating',
  [OperationState.COMPENSATED]: 'compensated',
};
const STEP = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
/**
 * What the servers of a suspended organization are still sent, besides the steps of a deployment
 * already under way (ADR 0037, section 7): the sets that keep their private network as it runs.
 * Every other new action is refused: the organization keeps what runs, and does nothing new.
 */
const WHILE_SUSPENDED: ReadonlySet<ActionKind> = new Set<ActionKind>([
  'configurePeers',
  'configurePrivateNetwork',
]);
/** The actions that read or write a whole volume, which is not removed meanwhile. */
const COPIES: readonly ActionKind[] = ['backupVolume', 'restoreVolume'];
/** What may be given up on its server: it changes nothing there, and undoing it leaves nothing. */
const CANCELLABLE: readonly ActionKind[] = ['dumpDatabase', 'backupVolume'];
/** Largest history page; callers may ask for one more row to learn whether another page exists. */
export const MAX_HISTORY_PAGE = 100;
/** Most actions one deployment's timeline lists; callers may ask for one more. */
export const MAX_DEPLOYMENT_ACTIONS = 200;

/**
 * A result as it is stored: a CollectFacts result without the server's private networks, which
 * the control plane reads only to choose an organization's range and never keeps (ADR 0037).
 */
function storedResult(result: ActionResult): ActionResult {
  if (result.result.case !== 'facts') return result;
  const stored = clone(ActionResultSchema, result);
  if (stored.result.case === 'facts') stored.result.value.privatePrefixes = [];
  return stored;
}

/** Finished actions whose secrets are forgotten in one transaction. */
const FORGET_BATCH = 100;
/**
 * A Git token lives an hour (ADR 0030): past a day, no deployment has anything to revoke, and one
 * that never cleared it, because it was deleted for instance, will not.
 */
const GIT_TOKEN_KEPT_MS = 24 * 3600_000;

/**
 * Durable action queue between the control plane and its agents (PLAN M1.4a2). Delivery is at
 * least once: every stream (re)delivers the node's unfinished actions, and the agent journal
 * replays a known idempotency key instead of executing it twice.
 */
@Injectable()
export class AgentActions {
  constructor(
    @Inject(AGENT_ACTION_STORE) private readonly store: AgentActionStore,
    @Inject(NODE_STORE) private readonly nodes: NodeStore,
    @Inject(FLEET_TRANSACTION) private readonly transaction: FleetTransaction,
    private readonly events: DomainEventBus,
    private readonly suspensions: OrganizationSuspensions,
    @Inject(NODE_IMAGE_STORE) private readonly images: NodeImageStore,
  ) {}

  /** Queues `action` for a node. The same idempotency key returns the existing action. */
  async enqueue(
    input: {
      organizationId: string;
      nodeId: string;
      idempotencyKey: string;
      action: ActionRequest['action'];
      deadline: Date;
      actor: Actor;
      /** The deployment that needs the action, listed in its application's history. */
      origin?: { applicationId: string; deploymentId: string };
      /**
       * Admit the action only when no other action of the node is unfinished (an agent upgrade,
       * ADR 0028): `node_busy` otherwise. Every admission locks the node, so the check holds.
       */
      exclusive?: boolean;
      /**
       * A step of an operation already under way, such as a database's: like a deployment's, it
       * goes on while the organization is suspended.
       */
      underway?: boolean;
    },
    now = new Date(),
  ): Promise<{ id: string; created: boolean }> {
    const kind = input.action.case;
    const lifetime = input.deadline.getTime() - now.getTime();
    if (
      !kind ||
      !ACTION_KINDS.includes(kind) ||
      !IDEMPOTENCY_KEY.test(input.idempotencyKey) ||
      !isTenantId(input.nodeId) ||
      (input.origin &&
        !(isTenantId(input.origin.applicationId) && isTenantId(input.origin.deploymentId))) ||
      !(lifetime > 0 && lifetime <= MAX_ACTION_LIFETIME_MS)
    )
      throw new InvalidInputError('invalid_agent_action', 'Invalid agent action request.');
    const request = create(ActionRequestSchema, { action: input.action });
    return this.transaction.runTenant(input.organizationId, async () => {
      if (!input.origin && !input.underway && !WHILE_SUSPENDED.has(kind))
        await this.suspensions.assertNotSuspended(input.organizationId);
      // One admission at a time per node: an exclusive one sees every action admitted before it.
      if (!(await this.nodes.lockForAdmission(input.organizationId, input.nodeId)))
        throw new NotFoundError('resource');
      const node = await this.nodes.findById(input.organizationId, input.nodeId);
      if (!node || node.status === 'removed') throw new NotFoundError('resource');
      const existing = await this.store.findByKey(
        input.organizationId,
        input.nodeId,
        input.idempotencyKey,
      );
      if (existing) return { id: existing.id, created: false };
      if (
        input.exclusive &&
        (await this.store.hasUnfinished(input.organizationId, input.nodeId, null, now))
      )
        throw new ConflictError('node_busy', 'Another action of this server is not finished.');
      const record: AgentActionRecord = {
        id: uuidv7(),
        organizationId: input.organizationId,
        nodeId: input.nodeId,
        kind,
        idempotencyKey: input.idempotencyKey,
        payload: toBinary(ActionRequestSchema, request),
        holdsSecrets: holdsSecrets(request),
        leaseEpoch: node.leaseEpoch,
        deadline: input.deadline,
        state: 'queued',
        step: '',
        attempts: 0,
        result: null,
        error: null,
        requestedBy: input.actor.id ?? null,
        applicationId: input.origin?.applicationId ?? null,
        deploymentId: input.origin?.deploymentId ?? null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      if (!(await this.store.insert(record))) {
        const winner = await this.store.findByKey(
          input.organizationId,
          input.nodeId,
          input.idempotencyKey,
        );
        if (!winner) throw new NotFoundError('resource');
        return { id: winner.id, created: false };
      }
      // Whoever asks for the pull, the image is on the server from then on (#217).
      if (input.action.case === 'pullImage' && pinnedByDigest(input.action.value.imageRef))
        await this.images.pulled(
          input.organizationId,
          input.nodeId,
          input.action.value.imageRef,
          now,
        );
      await this.events.publish([
        this.event('queued', record, input.actor, { idempotencyKey: record.idempotencyKey }),
      ]);
      return { id: record.id, created: true };
    });
  }

  /**
   * Whether the node copies this volume now, to a bucket or from one. Runs inside the caller's
   * `runTenant`, with the volume's row locked: what asks for a copy locks it too.
   */
  async copying(
    organizationId: string,
    nodeId: string,
    volume: string,
    now: Date,
  ): Promise<boolean> {
    return (await this.copies(organizationId, nodeId, now)).some((copy) => copy.volume === volume);
  }

  /**
   * Whether a backup that freezes what uses one of these volumes has not ended on the node: the
   * server stops none of it meanwhile (ADR 0038, section 6). Runs inside the caller's `runTenant`.
   */
  async pausing(
    organizationId: string,
    nodeId: string,
    volumes: readonly string[],
    now: Date,
  ): Promise<boolean> {
    return (await this.copies(organizationId, nodeId, now)).some(
      (copy) => 'pause' in copy && copy.pause && volumes.includes(copy.volume),
    );
  }

  private async copies(organizationId: string, nodeId: string, now: Date) {
    const copies = await this.store.unfinished(organizationId, nodeId, COPIES, now);
    return copies.flatMap(({ payload }) => {
      const { action } = fromBinary(ActionRequestSchema, payload);
      return action.case === 'backupVolume' || action.case === 'restoreVolume'
        ? [action.value]
        : [];
    });
  }

  /**
   * The Git token a deployment's build still holds once the build has ended (ADR 0030), and when
   * the build was queued: the token was minted then, and lasts an hour. Undefined while the build
   * runs, when it has no token, or once the token is cleared. Runs inside the caller's `runTenant`.
   */
  async buildToken(
    organizationId: string,
    deploymentId: string,
  ): Promise<{ token: Secret; queuedAt: Date } | undefined> {
    const request = await this.endedBuild(organizationId, deploymentId);
    if (!request) return undefined;
    return { token: new Secret(request.gitToken), queuedAt: request.queuedAt };
  }

  /**
   * Removes the Git token from a deployment's ended build action, once it is revoked or expired.
   * True when this call removed it: a token is cleared, and audited, once. Runs inside the
   * caller's `runTenant`, the action locked until it ends.
   */
  async clearBuildToken(organizationId: string, deploymentId: string): Promise<boolean> {
    const request = await this.endedBuild(organizationId, deploymentId);
    if (!request) return false;
    const { payload, held } = withoutSecrets(request.payload, { gitToken: 'forget' });
    await this.store.replacePayload(organizationId, request.id, payload, held);
    return true;
  }

  /** The deployment's build action, locked, once it has ended and while it holds a token. */
  private async endedBuild(organizationId: string, deploymentId: string) {
    if (!isTenantId(deploymentId)) return undefined;
    const stored = await this.store.lockByKey(organizationId, `d:${deploymentId}:build`);
    if (!stored || !isTerminalAction(stored.state)) return undefined;
    const { action } = fromBinary(ActionRequestSchema, stored.payload);
    if (action.case !== 'buildImage' || action.value.gitToken === '') return undefined;
    return {
      id: stored.id,
      payload: stored.payload,
      gitToken: action.value.gitToken,
      queuedAt: stored.createdAt,
    };
  }

  /**
   * The application's actions, newest first, with a safe summary instead of their raw result and
   * error. The caller checks read access to the application; this only scopes rows to it.
   */
  async history(
    organizationId: string,
    applicationId: string,
    beforeId: string | undefined,
    limit: number,
  ): Promise<AgentActionView[]> {
    if (
      !isTenantId(applicationId) ||
      (beforeId !== undefined && !isTenantId(beforeId)) ||
      !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_HISTORY_PAGE + 1)
    )
      throw new InvalidInputError('invalid_agent_action_page', 'Invalid agent action page.');
    const entries = await this.transaction.runTenant(organizationId, () =>
      this.store.forApplication(organizationId, applicationId, beforeId, limit),
    );
    return entries.map(actionView);
  }

  /**
   * The deployment's actions, oldest first, with a safe summary (#265). The caller checks read
   * access to the deployment's application; this only scopes rows to the deployment.
   */
  async forDeployment(
    organizationId: string,
    deploymentId: string,
    limit: number,
  ): Promise<AgentActionView[]> {
    if (
      !isTenantId(deploymentId) ||
      !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_DEPLOYMENT_ACTIONS + 1)
    )
      throw new InvalidInputError('invalid_agent_action_page', 'Invalid agent action page.');
    const entries = await this.transaction.runTenant(organizationId, () =>
      this.store.forDeployment(organizationId, deploymentId, limit),
    );
    return entries.map(actionView);
  }

  /**
   * Ends the node's actions past their deadline: no agent starts one any more. Every stream of the
   * node does it first; whoever waits for an action does too, since a server that is away opens
   * none. Runs inside the caller's `runTenant`.
   */
  async expireOverdue(organizationId: string, nodeId: string, now: Date): Promise<void> {
    const expired = await this.store.expire(organizationId, nodeId, now);
    for (const record of expired) await this.forgetSecrets(record);
    if (expired.length)
      await this.events.publish(
        expired.map((record) =>
          this.event(
            'expired',
            record,
            { kind: 'system' },
            { idempotencyKey: record.idempotencyKey },
          ),
        ),
      );
  }

  /** Unfinished actions of the node not yet sent on this stream; overdue ones expire first. */
  async deliverable(
    identity: NodeIdentity,
    sent: ReadonlySet<string>,
    now = new Date(),
  ): Promise<ActionRequest[]> {
    return this.transaction.runTenant(identity.organizationId, async () => {
      await this.expireOverdue(identity.organizationId, identity.nodeId, now);
      const records = await this.store.deliverable(identity.organizationId, identity.nodeId, now);
      return records
        .filter((record) => !sent.has(record.id))
        .map((record) =>
          create(ActionRequestSchema, {
            ...fromBinary(ActionRequestSchema, record.payload),
            actionId: record.id,
            idempotencyKey: record.idempotencyKey,
            deadlineUnixMs: BigInt(record.deadline.getTime()),
            leaseEpoch: BigInt(record.leaseEpoch),
          }),
        );
    });
  }

  /**
   * Gives up the copy that an action makes, which no one wants any more; nothing for any other action,
   * nor for one that ended. Its server is told until the action ends, and the action ends as that server
   * says, or when its deadline passes. Runs inside the caller's `runTenant`.
   */
  async cancel(organizationId: string, id: string, now: Date): Promise<void> {
    await this.store.requestCancel(organizationId, id, CANCELLABLE, now);
  }

  /** The unfinished actions sent on this stream that were given up since, or before. */
  async givenUp(identity: NodeIdentity, sent: ReadonlySet<string>): Promise<string[]> {
    const ids = await this.transaction.runTenant(identity.organizationId, () =>
      this.store.givenUp(identity.organizationId, identity.nodeId),
    );
    return ids.filter((id) => sent.has(id));
  }

  /** Records an agent update for one of its own actions; foreign or unknown ids are ignored. */
  async record(identity: NodeIdentity, update: ActionUpdate, now = new Date()): Promise<void> {
    const state = STATES[update.state];
    if (!isTenantId(update.actionId) || !state) return;
    const step = STEP.test(update.step) ? update.step : '';
    const result = update.result ? toJson(ActionResultSchema, storedResult(update.result)) : null;
    await this.transaction.runTenant(identity.organizationId, async () => {
      const changed = await this.store.apply(
        identity.organizationId,
        identity.nodeId,
        update.actionId,
        {
          state,
          step,
          attempts: Math.min(update.attempts, 1_000_000),
          result,
          // Agents send fixed, redacted messages; keep them bounded anyway.
          error: update.error ? update.error.slice(0, 256) : null,
          at: now,
        },
      );
      // A CollectFacts result refreshes the node's capacity and versions (scheduling input).
      if (changed?.state === 'succeeded' && update.result?.result.case === 'facts')
        await this.nodes.updateFacts(
          identity.organizationId,
          identity.nodeId,
          sanitizeFacts(factsFromProto(update.result.result.value)),
        );
      if (changed?.state === 'succeeded' && update.result?.result.case === 'imageRemoval')
        await this.imageAnswered(changed, update.result.result.value.outcome, now);
      if (isTerminalAction(state)) {
        // One that expired and never ran stays expired, which changes nothing but ends it.
        const ended =
          changed ??
          (await this.store.findById(identity.organizationId, identity.nodeId, update.actionId));
        if (ended) await this.forgetSecrets(ended);
      }
      if (changed && isTerminalAction(changed.state))
        await this.events.publish([
          this.event(
            changed.state,
            changed,
            { kind: 'node', id: identity.nodeId },
            {
              step: changed.step,
              // Owners of the action (the deployment pipeline) wake up on its key.
              idempotencyKey: changed.idempotencyKey,
              ...(changed.error ? { error: changed.error } : {}),
            },
          ),
        ]);
    });
  }

  /**
   * What an agent answered about an image (#217). One that is gone is forgotten, and audited when the
   * agent removed it. One that something still uses, or that someone tagged, stays recorded, to be
   * asked for again another day.
   */
  private async imageAnswered(
    record: AgentActionRecord,
    outcome: ImageRemoval,
    now: Date,
  ): Promise<void> {
    const { action } = fromBinary(ActionRequestSchema, record.payload);
    if (
      action.case !== 'removeImage' ||
      (outcome !== ImageRemoval.REMOVED && outcome !== ImageRemoval.ABSENT)
    )
      return;
    const { id: actionId, organizationId, nodeId } = record;
    await this.images.gone(organizationId, nodeId, actionId);
    if (outcome === ImageRemoval.REMOVED)
      await this.events.publish([
        nodeImageRemoved({
          organizationId,
          nodeId,
          image: action.value.imageRef,
          actionId,
          at: now,
        }),
      ]);
  }

  /**
   * Takes every secret out of an action that is over, in the transaction that ends it (SPEC section
   * 9): the queue keeps its history, encrypted, and no secret with it. An expired action that its
   * server may still be sent keeps them until it answers (`isOver`).
   */
  private async forgetSecrets(record: AgentActionRecord): Promise<void> {
    if (record.holdsSecrets && isOver(record)) await this.forget(record, 'keep');
  }

  /**
   * Takes their secrets out of every finished action that still holds some: those of a release that
   * kept them, those of a server that was removed before it answered, and the Git token of a build
   * whose deployment never cleared it. One that cannot be decrypted is left as it is, and counted.
   */
  async forgetFinished(
    now = new Date(),
  ): Promise<{ forgotten: number; unreadable: number; failed: number }> {
    const total = { forgotten: 0, unreadable: 0, failed: 0 };
    let last: string | undefined;
    do {
      const page = await this.store.organizations(last, FORGET_BATCH);
      for (const organizationId of page) {
        if (!isTenantId(organizationId)) continue;
        try {
          const { forgotten, unreadable } = await this.forgetFinishedOf(organizationId, now);
          total.forgotten += forgotten;
          total.unreadable += unreadable;
        } catch {
          // Its data key cannot be read, for instance: the others do not wait for it.
          total.failed++;
        }
      }
      last = page.at(-1);
    } while (last !== undefined);
    return total;
  }

  private async forgetFinishedOf(organizationId: string, now: Date) {
    const done = { forgotten: 0, unreadable: 0 };
    const buildsBefore = new Date(now.getTime() - GIT_TOKEN_KEPT_MS);
    let last: string | undefined;
    do {
      last = await this.transaction.runTenant(organizationId, async () => {
        const page = await this.store.holdingSecrets(
          organizationId,
          buildsBefore,
          last,
          FORGET_BATCH,
        );
        for (const { id, nodeId } of page) {
          try {
            const record = await this.store.findById(organizationId, nodeId, id);
            if (record) await this.forget(record, 'forget');
            done.forgotten++;
          } catch (error: unknown) {
            if (!(error instanceof ValueDecryptionError)) throw error;
            done.unreadable++;
          }
        }
        return page.at(-1)?.id;
      });
    } while (last !== undefined);
    return done;
  }

  private async forget(record: AgentActionRecord, gitToken: 'keep' | 'forget'): Promise<void> {
    const { payload, held } = withoutSecrets(record.payload, { gitToken });
    await this.store.replacePayload(record.organizationId, record.id, payload, held);
  }

  private event(
    what: string,
    record: AgentActionRecord,
    actor: Actor,
    payload: Record<string, unknown>,
  ) {
    return createEvent({
      type: `fleet.action.${what}`,
      organizationId: record.organizationId,
      actor,
      target: { type: 'agent_action', id: record.id },
      payload: { nodeId: record.nodeId, kind: record.kind as ActionKind, ...payload },
    });
  }
}
