import { Inject, Injectable } from '@nestjs/common';
import {
  type Actor,
  ConflictError,
  createEvent,
  type DomainEvent,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';
import type { ActionRequest } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { BackupCancellations } from '../../backups/application/backup-cancellations';
import { BackupRestores } from '../../backups/application/backup-restores';
import { RESTORE_STORE, type RestoreStore } from '../../backups/application/ports';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { parseConfirmationToken } from '../../confirmations/domain/confirmation-token';
import { DatabaseApplications } from '../../deployments/application/database-applications';
import { WorkloadNetworks } from '../../deployments/application/workload-networks';
import type { RedeployRefusal } from '../../deployments/domain/databases';
import type { StepOutcome } from '../../deployments/domain/pipeline';
import { MAX_ACTION_LIFETIME_MS } from '../../fleet/domain/agent-action';
import {
  type Database,
  type DatabasePlace,
  type DatabaseSize,
  isUnderway,
  operationKey,
  outcomeOf,
  sizeOf,
  VOLUME_NAME,
} from '../domain/database';
import { CONFIRMATION_PASSED, type DeletionStep, planDeletion } from '../domain/database-deletion';
import { planDatabase, underway } from '../domain/database-plan';
import { planRotation, type RotationProblem } from '../domain/database-rotation';
import { engineRuntime } from '../domain/engine-runtime';
import { unfitFor } from '../domain/image-requirements';

import {
  configureAction,
  databaseAction,
  eraseAction,
  removeAction,
  restoreAction,
  stopAction,
} from './database-actions';
import { DatabaseInPlace } from './database-in-place';
import {
  DATABASE_ACTIONS,
  DATABASE_LOGINS,
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  type DatabaseActions,
  type DatabaseLoginStore,
  type DatabaseStore,
  type DatabaseTransaction,
  inUse,
  loginInUse,
  restoringInPlace,
  type StoredDatabase,
} from './ports';

/** How long a server has for one step: pulling the image is the longest. */
const ACTION_LIFETIME_MS = 30 * 60_000;
/** What the columns of a failure hold. */
const MAX_FAILURE = 512;
/** Steps taken in one run before yielding; each one moves the operation forward. */
const MAX_ROUNDS = 20;

/** `dataRemoved` is false when its server was removed first: the data stays on that disk. */
export function databaseDeleted(
  { database, place }: StoredDatabase,
  actor: Actor,
  dataRemoved: boolean,
  now: Date,
): DomainEvent {
  return createEvent({
    type: 'database.deleted',
    organizationId: database.organizationId,
    actor,
    target: { type: 'database', id: database.id },
    payload: {
      projectId: database.projectId,
      environmentId: database.environmentId,
      databaseId: database.id,
      name: database.name,
      nodeId: place.nodeId,
      volume: place.volume,
      dataRemoved,
    },
    occurredAt: now,
  });
}

/**
 * Runs the operation of one database with the planner (ADR 0038, M5.1d). Each round is one
 * transaction that loads what was observed and applies what it calls for, so a run can stop
 * anywhere and the next one resumes: actions are keyed, and the state moves only from where it was
 * read. Every change of state is audited.
 */
@Injectable()
export class DatabaseRuns {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_LOGINS) private readonly logins: DatabaseLoginStore,
    @Inject(DATABASE_TRANSACTION) private readonly transaction: DatabaseTransaction,
    @Inject(DATABASE_ACTIONS) private readonly actions: DatabaseActions,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    private readonly networks: WorkloadNetworks,
    private readonly events: DomainEventBus,
    private readonly applications: DatabaseApplications,
    private readonly backups: BackupRestores,
    private readonly copies: BackupCancellations,
    private readonly inPlace: DatabaseInPlace,
    @Inject(RESTORE_STORE) private readonly restores: RestoreStore,
  ) {}

  /** `wait` while its server works for it; `done` when no operation is under way. */
  async run(
    organizationId: string,
    databaseId: string,
    clock = () => new Date(),
  ): Promise<'wait' | 'done'> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const outcome = await this.transaction.runTenant(organizationId, () =>
        this.round(databaseId, clock()),
      );
      if (outcome !== 'continue') return outcome;
    }
    return 'wait';
  }

  private async round(databaseId: string, now: Date): Promise<'continue' | 'wait' | 'done'> {
    let stored = await this.store.byId(databaseId);
    // A cut may take the place of a rotation under way: one of the two ends before the other looks.
    if (stored?.database.state === 'rotating') {
      await this.store.lock(databaseId);
      stored = await this.store.byId(databaseId);
    }
    if (!stored) return 'done';
    const { database, place } = stored;
    const inPlace = restoringInPlace(stored);
    switch (inPlace?.state) {
      case 'restoring':
        return this.inPlace.beside(stored, inPlace, now);
      case 'switching':
        return this.inPlace.switching(stored, inPlace, now);
      default:
    }
    if (!isUnderway(database.state))
      return inPlace
        ? this.inPlace.redeploying(stored, inPlace, now)
        : this.inPlace.evict(stored, now);
    if (place.nodeRemoved)
      return database.state === 'deleting'
        ? this.forget(stored, false, now)
        : this.settle(stored, SERVER_REMOVED, now);
    // A server that is away ends nothing itself: what it was asked too long ago ends here.
    await this.actions.expireOverdue(database.organizationId, place.nodeId, now);
    const prefix = operationKey(database);
    const steps = await this.pipeline.stepsUnder(prefix);
    const routes = await this.networks.routes([place.allocationId], now);
    const routed = routes.get(place.allocationId);
    const answered = new Map(
      [...steps].map(([key, outcome]) => [key.slice(prefix.length), outcome]),
    );
    // Before any container writes to it: from here on, one that is missing took the data with it.
    if (answered.get('volume')?.state === 'succeeded' && !place.volumeMade)
      await this.volumeMade(stored, now);
    if (database.state === 'rotating') return this.rotate(stored, answered, now);
    if (database.state === 'deleting') {
      const deletion = planDeletion(answered);
      switch (deletion.kind) {
        case 'wait':
          return 'wait';
        case 'gone':
          return this.forget(stored, true, now);
        case 'settle':
          return this.settle(stored, deletion.failure, now);
        case 'ask':
          return this.deletionStep(stored, deletion.step, now);
      }
    }
    const decision = planDatabase(
      {
        state: database.state,
        restoresWhole: engineRuntime(database.engine).restoresWhole,
        startedAt: database.operationAt,
        serverSeenAt: await this.seenAt(database, place),
        routed,
        unfit: await this.unfit(database, place),
        steps: answered,
      },
      now,
    );
    switch (decision.kind) {
      case 'done':
      case 'wait':
        return decision.kind;
      case 'settle':
        return this.settle(stored, decision.failure, now, decision);
      case 'ask': {
        const { step } = decision;
        if (step === 'restore') return this.restore(stored, decision.key, now);
        const zone = await this.pipeline.zone(database.environmentId);
        if (zone === undefined) return this.settle(stored, NO_ADDRESS, now);
        const logins =
          step === 'configure'
            ? await this.logins.list({ ...database, databaseId: database.id })
            : [];
        const asBefore = decision.previous
          ? { image: database.previousImage ?? database.image, ...database.previousSize }
          : {};
        const placed = { database: { ...database, ...asBefore }, place, zone, routed };
        const administrator =
          step === 'configure' ? await this.store.administrator(database) : undefined;
        const action = databaseAction(step, placed, logins, administrator);
        await this.ask(stored, decision.key, action, now);
        return 'wait';
      }
    }
  }

  /** Why its server cannot run it, by what that server last reported of itself. */
  private async unfit(database: Database, place: DatabasePlace) {
    const nodes = await this.pipeline.nodes(database.organizationId);
    const found = unfitFor(database, nodes.find(({ id }) => id === place.nodeId)?.facts ?? {});
    if (!found) return undefined;
    const why = `The server ${place.nodeName} ${found.why}.`;
    return { why, sure: found.image === database.image };
  }

  /** When a server that restores a backup was last heard of: only then does it matter. */
  private async seenAt(database: Database, place: DatabasePlace): Promise<Date | null> {
    if (database.state !== 'restoring') return null;
    const nodes = await this.pipeline.nodes(database.organizationId);
    return nodes.find(({ id }) => id === place.nodeId)?.lastHeartbeatAt ?? null;
  }

  /** Asks for the data of the backup, which the database can take from now on. */
  private async restore(
    stored: StoredDatabase,
    key: string,
    now: Date,
  ): Promise<'continue' | 'wait' | 'done'> {
    const { database, place, restore } = stored;
    if (!restore) throw new Error('a database that waits for a backup has none');
    // Refused when its target no longer opens it, since the restore was asked.
    const archive = await this.backups
      .archive(database.organizationId, restore.backupId)
      .catch((error: unknown) => {
        if (error instanceof ConflictError) return error;
        throw error;
      });
    if (archive instanceof ConflictError)
      return this.settle(stored, `The backup was not restored. ${archive.message}`, now);
    const deadline = new Date(now.getTime() + MAX_ACTION_LIFETIME_MS);
    const login = await loginInUse(this.logins, database);
    const administrator = await this.store.administrator(database);
    const action = restoreAction(database, place, archive, login, administrator);
    const actionId = await this.ask(stored, key, action, now, deadline);
    await this.restores.change(restore.id, { actionId }, now);
    return 'wait';
  }

  /** Every step ends before the confirmation that its server checks for the last one. */
  private async deletionStep(
    stored: StoredDatabase,
    step: DeletionStep,
    now: Date,
  ): Promise<'continue' | 'wait' | 'done'> {
    const { database, place } = stored;
    const token = await this.store.confirmation(database);
    const expiry = token && parseConfirmationToken(token.expose())?.claims.exp;
    if (!token || !expiry || now.getTime() >= expiry * 1000)
      return this.settle(stored, CONFIRMATION_PASSED, now);
    const action = {
      stop: () => stopAction(place),
      remove: () => removeAction(place),
      erase: () => eraseAction(place, token),
    }[step]();
    await this.ask(stored, step, action, now, new Date(expiry * 1000));
    return 'wait';
  }

  /** Its data is gone, or stays on a server that was removed: its records go. */
  private async forget(stored: StoredDatabase, dataRemoved: boolean, now: Date): Promise<'done'> {
    await this.store.delete(stored.database.id, now);
    await this.events.publish([databaseDeleted(stored, SYSTEM_ACTOR, dataRemoved, now)]);
    return 'done';
  }

  private async ask(
    { database, place }: StoredDatabase,
    key: string,
    action: ActionRequest['action'],
    now: Date,
    deadline = new Date(now.getTime() + ACTION_LIFETIME_MS),
  ): Promise<string> {
    const { id } = await this.actions.enqueue(
      {
        organizationId: database.organizationId,
        nodeId: place.nodeId,
        idempotencyKey: `${operationKey(database)}${key}`,
        action,
        deadline,
        actor: SYSTEM_ACTOR,
        underway: true,
      },
      now,
    );
    return id;
  }

  /** One round of a rotation (`planRotation`), which leaves the database running all along. */
  private async rotate(
    stored: StoredDatabase,
    steps: ReadonlyMap<string, StepOutcome>,
    now: Date,
  ): Promise<'continue' | 'wait' | 'done'> {
    const { database } = stored;
    const target = { ...database, databaseId: database.id };
    const logins = await this.logins.list(target);
    const context = {
      startedAt: database.operationAt,
      cuts: database.rotationCuts,
      replaces: database.rotationCuts && (await this.replaces(database)),
      logins: {
        pending: logins.some(({ givenFrom }) => givenFrom === null),
        givenFrom: logins.find(inUse)?.givenFrom ?? now,
        old: logins.some(({ retiredAt }) => retiredAt !== null),
      },
      steps,
      copy: engineRuntime(database.engine).configuresAlone
        ? await this.store.lastCopy(database.id)
        : undefined,
    };
    const refused = new Map<string, RedeployRefusal>();
    for (;;) {
      const users = await this.applications.using(database);
      const decision = planRotation({ ...context, users, refused }, now);
      switch (decision.kind) {
        case 'wait':
          return 'wait';
        case 'give_up_copy':
          await this.copies.giveUpOf(target, SYSTEM_ACTOR, now);
          return 'wait';
        case 'deploy':
          // One refused now is not asked again in this round: it is in the next, if others end.
          for (const id of decision.applications) {
            const why = await this.applications.deployAgain(database, id, now);
            if (why !== undefined) refused.set(id, why);
          }
          continue;
        case 'ask': {
          const set = {
            all: logins,
            newest: logins.slice(0, 1),
            current: logins.filter(inUse),
          }[decision.logins];
          const administrator = await this.store.administrator(database);
          const action = configureAction(database, stored.place, set, administrator);
          await this.ask(stored, decision.key, action, now);
          return 'wait';
        }
        case 'give':
          await this.logins.give(target, now);
          // Nothing else was in the set: the engine refuses the old one already.
          if (database.rotationCuts) await this.logins.forget(target, 'retired');
          return 'continue';
        case 'retired':
          await this.logins.forget(target, 'retired');
          return 'continue';
        case 'settle':
          // One the engine did not take was never given to anyone.
          await this.logins.forget(target, 'pending');
          return decision.failure === null
            ? this.settle(stored, null, now)
            : this.settle(stored, null, now, {
                undone: decision.failure,
                problem: decision.problem,
              });
      }
    }
  }

  /** Whether the rotation that a cut took the place of still asks something of the server. */
  private async replaces({ id, operation }: Database): Promise<boolean> {
    const before = await this.pipeline.stepsUnder(operationKey({ id, operation: operation - 1 }));
    return [...before.values()].some(underway);
  }

  private async volumeMade({ database, place }: StoredDatabase, now: Date): Promise<void> {
    const id = await this.store.volumeMade(database.id, now);
    if (id === undefined) return;
    await this.events.publish([
      createEvent({
        type: 'volume.made',
        organizationId: database.organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'volume', id },
        payload: {
          projectId: database.projectId,
          environmentId: database.environmentId,
          databaseId: database.id,
          name: VOLUME_NAME,
          nodeId: place.nodeId,
        },
        occurredAt: now,
      }),
    ]);
  }

  private async settle(
    { database, restore }: StoredDatabase,
    failure: string | null,
    now: Date,
    { undone, problem, soiled }: Outcome = {},
  ): Promise<'continue' | 'done'> {
    if (!isUnderway(database.state)) return 'done';
    const state = failure === null ? outcomeOf(database.state) : ('failed' as const);
    const reason = failure ?? undone;
    let what: string = state;
    let update: { image: string; previousImage: null; updateFailure: string | null } | undefined;
    if (database.state === 'updating') {
      if (failure === null) what = undone === undefined ? 'updated' : 'update_undone';
      // One that did not hold leaves the image it ran before, for the next start too.
      const image = (reason !== undefined && database.previousImage) || database.image;
      const updateFailure = undone?.slice(0, MAX_FAILURE) ?? null;
      update = { image, previousImage: null, updateFailure };
    }
    let resize:
      { size: DatabaseSize; previousSize: null; resizeFailure: string | null } | undefined;
    if (database.state === 'resizing') {
      if (failure === null) what = undone === undefined ? 'resized' : 'resize_undone';
      // One that did not hold leaves the size it had before, for the next start too.
      const size = sizeOf((reason !== undefined && database.previousSize) || database);
      resize = {
        size,
        previousSize: null,
        resizeFailure: undone?.slice(0, MAX_FAILURE) ?? null,
      };
    }
    const restored = database.state === 'restoring' ? restore : null;
    if (restored && failure === null) what = 'restored';
    const rotating = database.state === 'rotating' && failure === null;
    if (rotating) what = undone === undefined ? 'rotated' : 'rotation_incomplete';
    const to = {
      state,
      failure: failure?.slice(0, MAX_FAILURE) ?? null,
      ...update,
      ...resize,
      ...(rotating
        ? {
            rotationFailure: undone?.slice(0, MAX_FAILURE) ?? null,
            rotationProblem: problem ?? null,
          }
        : {}),
    };
    // Moved meanwhile: the next round reads it again.
    if (!(await this.store.move(database, to, now))) return 'continue';
    // The room of the size that it no longer needs is free.
    if (resize) await this.store.reserve(database.id, resize.size, now);
    if (restored)
      await this.restores.change(
        restored.id,
        {
          state: failure === null ? 'succeeded' : 'failed',
          failure: to.failure,
          soiled: soiled === true,
          endedAt: now,
        },
        now,
      );
    await this.events.publish([
      createEvent({
        type: `database.${what}`,
        organizationId: database.organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'database', id: database.id },
        payload: {
          projectId: database.projectId,
          environmentId: database.environmentId,
          databaseId: database.id,
          name: database.name,
          from: database.state,
          ...(update ? { image: update.image } : {}),
          ...resize?.size,
          ...(restored ? { backupId: restored.backupId } : {}),
          ...(reason === undefined ? {} : { reason }),
        },
        occurredAt: now,
      }),
    ]);
    // Then what nothing uses any more.
    return 'continue';
  }
}

/** What an operation that ended leaves to say, beside its failure. */
interface Outcome {
  /** Why an update or a resize was undone, or a rotation left unfinished. */
  readonly undone?: string;
  readonly problem?: RotationProblem;
  /** Part of a backup may be in the volume. */
  readonly soiled?: boolean;
}

const SERVER_REMOVED =
  'The server that holds the data of this database was removed, so the database cannot run.';
/** Creating it was refused without one, and the environment has kept its names since. */
const NO_ADDRESS = 'The names of the environment or of its project no longer make an address.';
