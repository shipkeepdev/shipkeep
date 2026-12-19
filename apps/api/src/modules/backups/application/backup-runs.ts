import { create } from '@bufbuild/protobuf';
import { Inject, Injectable } from '@nestjs/common';
import { SYSTEM_ACTOR } from '@shipkeep/domain';
import { type ActionRequest, DumpDatabaseSchema } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { agentEngine } from '../../data/application/database-actions';
import { DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import { acceptsConnections, ENGINE_DATABASE } from '../../data/domain/database';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { MAX_ACTION_LIFETIME_MS } from '../../fleet/domain/agent-action';
import { ExternalOperations } from '../../operations/application/external-operations';
import { ENDED, type OperationKind } from '../../operations/domain/external-operation';
import { type Backup, dumpKey, firstLine } from '../domain/backup';
import { type BackupDecision, planBackup } from '../domain/backup-plan';
import { archiveKey, PART_SIZE } from '../domain/backup-upload';

import { BackupRemovals } from './backup-removals';
import { backupEvent } from './backup-requests';
import {
  BACKUP_ACTIONS,
  BACKUP_STORAGE,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_TRANSACTION,
  BACKUP_WAKER,
  type BackupActions,
  type BackupStorage,
  type BackupStore,
  type BackupTargetStore,
  type BackupTransaction,
  type BackupWaker,
} from './ports';

/** Steps taken in one run before yielding; each one moves the backup forward. */
const MAX_ROUNDS = 20;
/** When a backup is looked at again: its server works, or its storage does not answer. */
const RECHECK_SECONDS = 15;

/** What a round leaves: whether another follows, and the external operation to run before it. */
interface Round {
  readonly next: 'continue' | 'done' | { readonly seconds: number };
  readonly operation?: string;
}

/**
 * Runs one backup with the planner (ADR 0038, M5.2d). Each round is one transaction that loads what
 * was observed and applies what it calls for: the state moves with the operation or the action it
 * is for, so a run can be killed anywhere and the next one goes on. The storage is only asked
 * between two rounds, by the external operation the round before recorded.
 */
@Injectable()
export class BackupRuns {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_STORAGE) private readonly storage: BackupStorage,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    @Inject(BACKUP_ACTIONS) private readonly actions: BackupActions,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    @Inject(BACKUP_WAKER) private readonly waker: Pick<BackupWaker, 'wakeTest'>,
    private readonly removals: BackupRemovals,
    private readonly operations: ExternalOperations,
    private readonly events: DomainEventBus,
  ) {}

  /** In how many seconds to look again at the latest; undefined once the backup has ended. */
  async run(
    organizationId: string,
    backupId: string,
    clock = () => new Date(),
    cancel?: AbortSignal,
  ): Promise<number | undefined> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const { next, operation } = await this.transaction.runTenant(organizationId, () =>
        this.round(backupId, clock()),
      );
      if (operation)
        try {
          await this.operations.run(organizationId, operation, clock, undefined, cancel);
        } catch {
          // It stays recorded, and what it left behind is removed later (ADR 0036). A backup that
          // needs its outcome looks again soon.
          if (next === 'continue') return RECHECK_SECONDS;
        }
      if (next === 'done') return undefined;
      if (next !== 'continue') return next.seconds;
    }
    return RECHECK_SECONDS;
  }

  private async round(backupId: string, now: Date): Promise<Round> {
    const backup = await this.store.lock(backupId);
    if (!backup) return { next: 'done' };
    if (backup.endedAt) {
      // Removed since: what its archive needs, which recovery also looks after.
      const { deletedAt, operationId } = backup;
      return { next: 'done', ...(deletedAt && operationId ? { operation: operationId } : {}) };
    }
    // Its state does not change between here and the next attempt, which it must be running for.
    if (backup.state === 'waiting' && backup.databaseId)
      await this.databases.lock(backup.databaseId);
    const stored = backup.databaseId ? await this.databases.byId(backup.databaseId) : undefined;
    const decision = planBackup(
      {
        backup,
        operation: await this.operation(backup),
        dump: stored && (await this.dump(backup, stored.place.nodeId, now)),
        database: stored && {
          running: acceptsConnections(stored.database.state) && !stored.place.nodeRemoved,
          serverSeenAt: await this.seenAt(backup.organizationId, stored.place.nodeId),
        },
      },
      now,
    );
    switch (decision.kind) {
      case 'done':
        return { next: 'done' };
      case 'wait': {
        const seconds = decision.until
          ? Math.ceil((decision.until.getTime() - now.getTime()) / 1000)
          : RECHECK_SECONDS;
        return { next: { seconds } };
      }
      case 'operate':
        return { next: 'continue', ...(backup.operationId && { operation: backup.operationId }) };
      case 'dump':
        return this.copy(backup, decision.uploadId, now);
      case 'complete': {
        const { uploadId, partSizeBytes } = backup;
        const { archive, tables } = decision;
        const operationId = await this.begin('backup_upload_completion', backup, now, {
          ...archive,
          uploadId,
          partSizeBytes,
        });
        const sent = { operationId, ...archive, tables };
        await this.store.change(backup.id, { state: 'completing', ...sent }, now);
        return { next: 'continue', operation: operationId };
      }
      case 'start':
        return this.start(backup, now);
      case 'retry':
      case 'end':
        return this.settle(backup, decision, now);
    }
  }

  private async operation({ organizationId, state, operationId }: Backup) {
    if (!operationId || (state !== 'starting' && state !== 'completing')) return undefined;
    const operation = await this.operations.find(organizationId, operationId);
    return {
      ended: ENDED.has(operation.state),
      attempts: operation.attempts,
      result: operation.result,
    };
  }

  private async dump(backup: Backup, nodeId: string, now: Date) {
    if (backup.state !== 'copying') return undefined;
    // A server that is away ends nothing itself: what it was asked too long ago ends here.
    await this.actions.expireOverdue(backup.organizationId, nodeId, now);
    const key = dumpKey(backup);
    return (await this.pipeline.stepsUnder(key)).get(key);
  }

  private async seenAt(organizationId: string, nodeId: string): Promise<Date | null> {
    const node = (await this.pipeline.nodes(organizationId)).find(({ id }) => id === nodeId);
    return node?.lastHeartbeatAt ?? null;
  }

  /** Asks the database's server for the copy, with what encrypts it and where it goes. */
  private async copy(backup: Backup, uploadId: string, now: Date): Promise<Round> {
    const { organizationId, databaseId, targetId, objectKey } = backup;
    const stored = databaseId ? await this.databases.byId(databaseId) : undefined;
    const target = targetId ? await this.targets.find(organizationId, targetId) : undefined;
    const credentials = target && (await this.targets.credentials(organizationId, target.id));
    if (!stored || !target || !credentials) {
      const failure = stored ? 'target_removed' : 'database_stopped';
      return this.settle(backup, { kind: 'end', state: 'failed', failure, clean: true }, now);
    }
    // The server connects to that host alone: the one every address signed for it will name.
    const [part] = await this.storage.sign(
      { location: target, credentials, key: objectKey },
      uploadId,
      { first: 1, count: 1 },
      1,
    );
    const action: ActionRequest['action'] = {
      case: 'dumpDatabase',
      value: create(DumpDatabaseSchema, {
        engine: agentEngine(backup.engine),
        containerId: stored.place.container,
        database: ENGINE_DATABASE,
        administratorPassword:
          (await this.databases.administrator(stored.database))?.expose() ?? '',
        s3Target: {
          endpointHost: new URL(part.url.expose()).host,
          objectKey,
          recipient: target.recipient,
          firstLine: firstLine(backup, await this.store.secret(backup)).expose(),
          partSizeBytes: BigInt(backup.partSizeBytes),
        },
      }),
    };
    const { id: actionId } = await this.actions.enqueue(
      {
        organizationId,
        nodeId: stored.place.nodeId,
        idempotencyKey: dumpKey(backup),
        action,
        deadline: new Date(now.getTime() + MAX_ACTION_LIFETIME_MS),
        actor: SYSTEM_ACTOR,
        underway: true,
      },
      now,
    );
    await this.store.change(backup.id, { state: 'copying', actionId, uploadId }, now);
    return { next: { seconds: RECHECK_SECONDS } };
  }

  /** Another attempt: another snapshot, under a key of its own. */
  private async start(backup: Backup, now: Date): Promise<Round> {
    const { organizationId, databaseId, databaseName, targetId, createdAt } = backup;
    const target = targetId ? await this.targets.find(organizationId, targetId) : undefined;
    if (!target || !databaseId)
      return this.settle(
        backup,
        { kind: 'end', state: 'failed', failure: 'target_removed', clean: false },
        now,
      );
    const attempt = backup.attempt + 1;
    const objectKey = archiveKey({
      prefix: target.prefix,
      databaseId,
      databaseName,
      backupId: backup.id,
      attempt,
      createdAt,
    });
    const next = { ...backup, attempt, objectKey };
    const operationId = await this.begin('backup_upload_start', next, now);
    await this.store.change(
      backup.id,
      {
        state: 'starting',
        attempt,
        objectKey,
        operationId,
        retryAt: null,
        actionId: null,
        uploadId: null,
        ...(backup.failure === 'archive_too_large' ? { partSizeBytes: PART_SIZE.max } : {}),
      },
      now,
    );
    return { next: 'continue', operation: operationId };
  }

  private async settle(
    backup: Backup,
    decision: Extract<BackupDecision, { kind: 'retry' | 'end' }>,
    now: Date,
  ): Promise<Round> {
    // With the change of state: whatever happens next, what the attempt left goes. Nothing can reach
    // it without its target, which is not removed before the backup ended.
    const operation =
      decision.clean && backup.targetId
        ? { operation: await this.begin('backup_removal', backup, now) }
        : {};
    const { failure } = decision;
    if (decision.kind === 'retry') {
      const { at } = decision;
      await this.store.change(
        backup.id,
        { state: 'waiting', failure, retryAt: at, operationId: null },
        now,
      );
      await this.publish('attempt_failed', backup, now, {
        reason: failure,
        retryAt: at.toISOString(),
      });
      const seconds = Math.ceil((at.getTime() - now.getTime()) / 1000);
      return { next: { seconds }, ...operation };
    }
    const { state } = decision;
    await this.store.change(
      backup.id,
      {
        state,
        // What made it wait is still why it had not succeeded when it was given up.
        ...(state === 'cancelled' ? {} : { failure }),
        retryAt: null,
        operationId: null,
        endedAt: now,
      },
      now,
    );
    await this.publish(state, backup, now, {
      ...(failure ? { reason: failure } : {}),
      ...(state === 'succeeded'
        ? { objectKey: backup.objectKey, sizeBytes: backup.sizeBytes, sha256: backup.sha256 }
        : {}),
    });
    if (state === 'succeeded' && backup.scheduleId) {
      await this.removals.retain(backup.scheduleId, now);
      // Whether it is due for one is decided there, in the order that placement takes its locks.
      await this.waker.wakeTest(backup.organizationId, backup.id);
    }
    return { next: 'done', ...operation };
  }

  private begin(
    kind: OperationKind,
    { id, organizationId, targetId, objectKey }: Backup,
    now: Date,
    more: Readonly<Record<string, unknown>> = {},
  ): Promise<string> {
    const intent = { backupId: id, targetId, objectKey, ...more };
    return this.operations.begin({ organizationId, kind, applicationId: null, intent }, now);
  }

  private publish(
    what: 'attempt_failed' | 'succeeded' | 'failed' | 'cancelled',
    backup: Backup,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    return this.events.publish([
      backupEvent(`backup_${what}`, backup, SYSTEM_ACTOR, now, {
        attempt: backup.attempt,
        ...payload,
      }),
    ]);
  }
}
