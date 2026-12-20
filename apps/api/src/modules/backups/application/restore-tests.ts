import { createHmac } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
  type Secret,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';
import type { ActionRequest } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  configureAction,
  databaseAction,
  eraseScratchAction,
  removeAction,
  restoreAction,
  stopAction,
} from '../../data/application/database-actions';
import { DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import { ENGINE_LOGIN, newPassword, runsDatabases } from '../../data/domain/database';
import { refusal } from '../../data/domain/database-placement';
import { databaseToRestore, restoreRoomBytes } from '../../data/domain/database-restore';
import { ENGINES } from '../../data/domain/engine-catalogue';
import { engineRuntime } from '../../data/domain/engine-runtime';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { type NodeView, schedulableNodes } from '../../deployments/domain/placement';
import { MAX_ACTION_LIFETIME_MS } from '../../fleet/domain/agent-action';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import type { Backup, DatabaseBackup } from '../domain/backup';
import {
  type ClearingStep,
  noRoom,
  planClearing,
  planTest,
  type RestoreTest,
  type RestoreTestReason,
  scratchName,
  scratchSize,
  type TestDecision,
  testDue,
  testKey,
  type TestStep,
} from '../domain/restore-test';

import { backupEvent } from './backup-requests';
import { BackupRestores } from './backup-restores';
import {
  BACKUP_ACTIONS,
  BACKUP_SCHEDULE_STORE,
  BACKUP_STORE,
  BACKUP_TRANSACTION,
  type BackupActions,
  type BackupScheduleStore,
  type BackupStore,
  type BackupTransaction,
  RESTORE_TEST_STORE,
  type RestoreTestStore,
} from './ports';

/** How long a server has for one step: pulling the image is the longest. */
const ACTION_LIFETIME_MS = 30 * 60_000;
/** Steps taken in one run before yielding; each one moves the test forward. */
const MAX_ROUNDS = 20;
/** When a test is looked at again while its server works for it. */
const RECHECK_SECONDS = 15;

type Round = 'continue' | 'done' | { readonly seconds: number };
const WAIT: Round = { seconds: RECHECK_SECONDS };
/** The control plane itself cannot go on, whatever the server would answer. */
const NOT_RUN = { state: 'skipped', reason: 'not_run', foundTables: null, left: true } as const;

/**
 * Restore tests (ADR 0038, section 7): a good backup of a schedule goes into a scratch database on
 * the server of the one it comes from, which already has that data, and nowhere else. Each round is
 * one transaction that loads what was observed and applies what it calls for, so a run can be killed
 * anywhere: the test is recorded before anything is asked of the server, and it is over only once
 * nothing of it is left there.
 */
@Injectable()
export class RestoreTests {
  constructor(
    @Inject(RESTORE_TEST_STORE) private readonly tests: RestoreTestStore,
    @Inject(BACKUP_STORE) private readonly backups: BackupStore,
    @Inject(BACKUP_SCHEDULE_STORE) private readonly schedules: BackupScheduleStore,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    @Inject(BACKUP_ACTIONS) private readonly actions: BackupActions,
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    private readonly restores: BackupRestores,
    private readonly events: DomainEventBus,
  ) {}

  /** In how many seconds to look again at the latest; undefined when there is nothing left to do. */
  async run(
    organizationId: string,
    backupId: string,
    clock = () => new Date(),
  ): Promise<number | undefined> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const next = await this.transaction.runTenant(organizationId, () =>
        this.round(organizationId, backupId, clock()),
      );
      if (next === 'done') return undefined;
      if (next !== 'continue') return next.seconds;
    }
    return RECHECK_SECONDS;
  }

  private async round(organizationId: string, backupId: string, now: Date): Promise<Round> {
    const test = await this.tests.lock(backupId);
    if (!test) return this.start(organizationId, backupId, now);
    if (test.clearedAt) return 'done';
    const backup = await this.backups.byId(backupId);
    if (backup?.subject !== 'database') throw new NotFoundError('backup');
    const node = (await this.pipeline.nodes(organizationId)).find(({ id }) => id === test.nodeId);
    // A server that is away ends nothing itself: what it was asked too long ago ends here.
    if (node) await this.actions.expireOverdue(organizationId, test.nodeId, now);
    const prefix = testKey(backupId);
    const steps = new Map(
      [...(await this.pipeline.stepsUnder(prefix))].map(([key, outcome]) => [
        key.slice(prefix.length),
        outcome,
      ]),
    );
    if (test.state !== 'running') {
      // Nothing can be asked of it any more: what it holds is its owner's.
      if (!node) return this.cleared(test, backup, now);
      const decision = planClearing(steps, answers(node, now), now);
      switch (decision.kind) {
        case 'wait':
          return WAIT;
        case 'later':
          return decision;
        case 'cleared':
          return this.cleared(test, backup, now);
        case 'ask':
          await this.ask(test, decision.key, clearing(decision.step, test), now);
          return WAIT;
      }
    }
    const server = node && { seenAt: node.lastHeartbeatAt };
    const decision = planTest({ test, server, steps }, now);
    if (decision.kind === 'wait') return WAIT;
    if (decision.kind === 'end') return this.end(test, backup, decision, now);
    const { step, key } = decision;
    if (step !== 'restore') {
      const action = await this.action(step, test, backup);
      if (!action) return this.end(test, backup, NOT_RUN, now);
      await this.ask(test, key, action, now);
      return WAIT;
    }
    const archive = await this.restores.archive(organizationId, backupId).catch(refused);
    if (!archive) return this.end(test, backup, NOT_RUN, now);
    const deadline = new Date(now.getTime() + MAX_ACTION_LIFETIME_MS);
    const login = await this.login(backup);
    const action = restoreAction(backup, test, archive, login, await this.administrator(backup));
    const actionId = await this.ask(test, key, action, now, deadline);
    await this.tests.change(backupId, { actionId }, now);
    return WAIT;
  }

  /** Records the test of a backup that is due for one, or why its server has no room for it. */
  private async start(organizationId: string, backupId: string, now: Date): Promise<Round> {
    const made = await this.backups.byId(backupId);
    // Of a volume, it has no engine to answer for it.
    if (made?.subject !== 'database') return 'done';
    const { databaseId } = made;
    // Removed since, or its database was: there is nothing to prove any more.
    if (!made.scheduleId || !databaseId || made.state !== 'succeeded') return 'done';
    if (!(await this.schedules.of({ databaseId }))?.restoreTestsSince) return 'done';
    // One placement at a time per organization (SPEC 6): nothing else takes that room meanwhile.
    await this.pipeline.lockPlacement(organizationId);
    if (await this.tests.lock(backupId)) return 'continue';
    const stored = await this.databases.byId(databaseId);
    if (!stored || stored.place.nodeRemoved) return 'done';
    const last = await this.tests.last(databaseId);
    if (last && (!last.clearedAt || !testDue(last, made.createdAt))) return 'done';
    // Locked from here on: neither it nor its target goes while it is tested.
    const backup = await this.restores
      .restorable({ organizationId }, backupId, 'database')
      .catch(refused);
    if (!backup) return 'done';

    const { nodeId } = stored.place;
    const size = scratchSize(backup, await this.tests.usedBytes(databaseId), leastRoom(backup));
    const reason =
      engineImage(backup) === undefined
        ? 'not_run'
        : await this.noRoom(organizationId, nodeId, { id: databaseId, ...size }, now);
    const name = scratchName(backupId);
    const test: RestoreTest = {
      backupId,
      organizationId,
      databaseId,
      nodeId,
      container: name,
      volume: name,
      ...size,
      state: reason ? 'skipped' : 'running',
      reason: reason ?? null,
      expectedTables: backup.tables,
      foundTables: null,
      actionId: null,
      createdAt: now,
      updatedAt: now,
      endedAt: reason ? now : null,
      clearedAt: reason ? now : null,
    };
    await this.tests.insert(test);
    await this.publish(reason ? 'skipped' : 'started', test, backup, now, {
      ...(reason ? { reason } : {}),
    });
    return 'continue';
  }

  private async noRoom(
    organizationId: string,
    nodeId: string,
    size: Parameters<typeof refusal>[0],
    now: Date,
  ): Promise<RestoreTestReason | undefined> {
    const node = (await this.pipeline.nodes(organizationId)).find(({ id }) => id === nodeId);
    if (!node) return 'server_unavailable';
    const load = await this.pipeline.load(organizationId);
    const server = schedulableNodes([node], load, now).at(0);
    if (!server) return 'server_unavailable';
    if (!runsDatabases(node.facts['agent_version'])) return 'agent_outdated';
    const why = refusal(size, server);
    return why && noRoom(why);
  }

  private async action(
    step: Exclude<TestStep, 'restore'>,
    test: RestoreTest,
    backup: DatabaseBackup,
  ): Promise<ActionRequest['action'] | undefined> {
    switch (step) {
      case 'probe':
        return eraseScratchAction(test);
      case 'configure':
        return configureAction(
          backup,
          test,
          [await this.login(backup)],
          await this.administrator(backup),
        );
      default: {
        const image = engineImage(backup);
        if (image === undefined) return undefined;
        const { environmentId, databaseName: name, engine, major } = backup;
        const { cpuMillis, memoryBytes, diskBytes } = test;
        return databaseAction(step, {
          database: {
            id: backup.id,
            environmentId,
            name,
            engine,
            major,
            image,
            cpuMillis,
            memoryBytes,
            diskBytes,
          },
          place: { container: test.container, volume: test.volume, volumeMade: false },
          zone: '',
          scratch: true,
        });
      }
    }
  }

  /**
   * The login of its scratch database, the same at each step: some engines restore under it. Its
   * password comes from the bytes drawn for that backup, which it does not tell. It opens nothing
   * once the test is over, and is written nowhere else.
   */
  private async login(backup: DatabaseBackup): Promise<{ name: string; password: Secret }> {
    return { name: ENGINE_LOGIN, password: await this.password(backup, 'login') };
  }

  /** That of its engine's administrator, where it has one: made the same way, and another one. */
  private async administrator(backup: DatabaseBackup): Promise<Secret | undefined> {
    return engineRuntime(backup.engine).administered
      ? this.password(backup, 'administrator')
      : undefined;
  }

  private async password(backup: DatabaseBackup, of: 'login' | 'administrator'): Promise<Secret> {
    const drawn = await this.backups.secret(backup);
    return newPassword(
      createHmac('sha256', drawn.expose()).update(`restore-test:${of}:${backup.id}`).digest(),
    );
  }

  private async ask(
    { organizationId, nodeId, backupId }: RestoreTest,
    key: string,
    action: ActionRequest['action'],
    now: Date,
    deadline = new Date(now.getTime() + ACTION_LIFETIME_MS),
  ): Promise<string> {
    const { id } = await this.actions.enqueue(
      {
        organizationId,
        nodeId,
        idempotencyKey: `${testKey(backupId)}${key}`,
        action,
        deadline,
        actor: SYSTEM_ACTOR,
        underway: true,
      },
      now,
    );
    return id;
  }

  private async end(
    test: RestoreTest,
    backup: Backup,
    { state, reason, foundTables, left }: Omit<Extract<TestDecision, { kind: 'end' }>, 'kind'>,
    now: Date,
  ): Promise<Round> {
    const clearedAt = left ? null : now;
    const change = { state, reason, foundTables, endedAt: now, clearedAt };
    await this.tests.change(test.backupId, change, now);
    await this.publish(state, test, backup, now, {
      expectedTables: test.expectedTables,
      foundTables,
      ...(reason ? { reason } : {}),
    });
    return 'continue';
  }

  private async cleared(test: RestoreTest, backup: Backup, now: Date): Promise<Round> {
    await this.tests.change(test.backupId, { clearedAt: now }, now);
    await this.publish('cleared', test, backup, now, {});
    return 'done';
  }

  private publish(
    what: 'started' | 'passed' | 'failed' | 'skipped' | 'cleared',
    { nodeId }: RestoreTest,
    backup: Backup,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    return this.events.publish([
      backupEvent(`restore_test_${what}`, backup, SYSTEM_ACTOR, now, { nodeId, ...payload }),
    ]);
  }
}

function clearing(step: ClearingStep, test: RestoreTest): ActionRequest['action'] {
  switch (step) {
    case 'stop':
      return stopAction(test);
    case 'remove':
      return removeAction(test);
    case 'erase':
      return eraseScratchAction(test);
  }
}

/**
 * What the engine needs to take that backup in: the memory it starts with, or all that the database had
 * where the data itself is in memory; and the disk its restore fills.
 */
function leastRoom(backup: DatabaseBackup): { memoryBytes: number; diskBytes: number } {
  const engine = ENGINES.find(({ id }) => id === backup.engine);
  return {
    memoryBytes: engine?.dataMemoryPercent ? backup.memoryBytes : (engine?.minMemoryBytes ?? 0),
    diskBytes: engine ? restoreRoomBytes(engine.id, backup.sizeBytes ?? 0) : 0,
  };
}

/** The image a restore of that backup would run; undefined once this release has none for it. */
function engineImage(backup: DatabaseBackup): string | undefined {
  try {
    return databaseToRestore(backup, { name: backup.databaseName }).image;
  } catch (error: unknown) {
    if (error instanceof InvalidInputError) return undefined;
    throw error;
  }
}

/** Nothing, for a backup that can be restored no more: removed, or its target was. */
function refused(error: unknown): undefined {
  if (error instanceof ConflictError || error instanceof NotFoundError) return undefined;
  throw error;
}

/** One that is late for a moment still gets what it is asked. */
function answers(node: NodeView, now: Date): boolean {
  const status = observedStatus({ ...node, status: node.status as NodeStatus }, now);
  return status !== 'down' && status !== 'enrolling' && status !== 'removed';
}
