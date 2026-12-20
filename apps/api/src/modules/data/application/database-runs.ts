import { Inject, Injectable } from '@nestjs/common';
import { type Actor, createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';
import type { ActionRequest } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { parseConfirmationToken } from '../../confirmations/domain/confirmation-token';
import { DatabaseApplications } from '../../deployments/application/database-applications';
import { WorkloadNetworks } from '../../deployments/application/workload-networks';
import type { RedeployRefusal } from '../../deployments/domain/databases';
import type { StepOutcome } from '../../deployments/domain/pipeline';
import { type Database, isUnderway, outcomeOf, VOLUME_NAME } from '../domain/database';
import { CONFIRMATION_PASSED, type DeletionStep, planDeletion } from '../domain/database-deletion';
import { planDatabase } from '../domain/database-plan';
import { planRotation, type RotationProblem } from '../domain/database-rotation';

import {
  configureAction,
  databaseAction,
  eraseAction,
  removeAction,
  stopAction,
} from './database-actions';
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
  type StoredDatabase,
} from './ports';

/** How long a server has for one step: pulling the image is the longest. */
const ACTION_LIFETIME_MS = 30 * 60_000;
/** What the columns of a failure hold. */
const MAX_FAILURE = 512;
/** Steps taken in one run before yielding; each one moves the operation forward. */
const MAX_ROUNDS = 20;

/** The keys of an operation's actions start with this; the rest is the step. */
export function operationKey(database: Pick<Database, 'id' | 'operation'>): string {
  return `db:${database.id}:${String(database.operation)}:`;
}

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
    const stored = await this.store.byId(databaseId);
    if (!stored || !isUnderway(stored.database.state)) return 'done';
    const { database, place } = stored;
    if (place.nodeRemoved)
      return database.state === 'deleting'
        ? this.forget(stored, false, now)
        : this.settle(database, SERVER_REMOVED, now);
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
          return this.settle(database, deletion.failure, now);
        case 'ask':
          return this.deletionStep(stored, deletion.step, now);
      }
    }
    const decision = planDatabase(
      { state: database.state, startedAt: database.operationAt, routed, steps: answered },
      now,
    );
    switch (decision.kind) {
      case 'done':
      case 'wait':
        return decision.kind;
      case 'settle':
        return this.settle(database, decision.failure, now, decision.undone);
      case 'ask': {
        const zone = await this.pipeline.zone(database.environmentId);
        if (zone === undefined) return this.settle(database, NO_ADDRESS, now);
        const logins =
          decision.step === 'configure'
            ? await this.logins.list({ ...database, databaseId: database.id })
            : [];
        const image = (decision.previous && database.previousImage) || database.image;
        const placed = { database: { ...database, image }, place, zone, routed };
        await this.ask(stored, decision.key, databaseAction(decision.step, placed, logins), now);
        return 'wait';
      }
    }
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
      return this.settle(database, CONFIRMATION_PASSED, now);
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
  ): Promise<void> {
    await this.actions.enqueue(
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
      logins: {
        pending: logins.some(({ givenFrom }) => givenFrom === null),
        givenFrom: logins.find(inUse)?.givenFrom ?? now,
        old: logins.some(({ retiredAt }) => retiredAt !== null),
      },
      steps,
    };
    const refused = new Map<string, RedeployRefusal>();
    for (;;) {
      const users = await this.applications.using(database);
      const decision = planRotation({ ...context, users, refused }, now);
      switch (decision.kind) {
        case 'wait':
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
          await this.ask(stored, decision.key, configureAction(stored.place, set), now);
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
            ? this.settle(database, null, now)
            : this.settle(database, null, now, decision.failure, decision.problem);
      }
    }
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
    database: Database,
    failure: string | null,
    now: Date,
    undone?: string,
    problem?: RotationProblem,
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
    const rotating = database.state === 'rotating' && failure === null;
    if (rotating) what = undone === undefined ? 'rotated' : 'rotation_incomplete';
    const to = {
      state,
      failure: failure?.slice(0, MAX_FAILURE) ?? null,
      ...update,
      ...(rotating
        ? {
            rotationFailure: undone?.slice(0, MAX_FAILURE) ?? null,
            rotationProblem: problem ?? null,
          }
        : {}),
    };
    // Moved meanwhile: the next round reads it again.
    if (!(await this.store.move(database, to, now))) return 'continue';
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
          ...(reason === undefined ? {} : { reason }),
        },
        occurredAt: now,
      }),
    ]);
    return 'done';
  }
}

const SERVER_REMOVED =
  'The server that holds the data of this database was removed, so the database cannot run.';
/** Creating it was refused without one, and the environment has kept its names since. */
const NO_ADDRESS = 'The names of the environment or of its project no longer make an address.';
