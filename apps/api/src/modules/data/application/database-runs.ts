import { Inject, Injectable } from '@nestjs/common';
import { createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { WorkloadNetworks } from '../../deployments/application/workload-networks';
import { type Database, isUnderway, outcomeOf, VOLUME_NAME } from '../domain/database';
import { planDatabase } from '../domain/database-plan';

import { databaseAction } from './database-actions';
import {
  DATABASE_ACTIONS,
  DATABASE_LOGINS,
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  type DatabaseActions,
  type DatabaseLoginStore,
  type DatabaseStore,
  type DatabaseTransaction,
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
    if (place.nodeRemoved) return this.settle(database, SERVER_REMOVED, now);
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
        await this.actions.enqueue(
          {
            organizationId: database.organizationId,
            nodeId: place.nodeId,
            idempotencyKey: `${prefix}${decision.key}`,
            action: databaseAction(decision.step, placed, logins),
            deadline: new Date(now.getTime() + ACTION_LIFETIME_MS),
            actor: SYSTEM_ACTOR,
            underway: true,
          },
          now,
        );
        return 'wait';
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
    const to = { state, failure: failure?.slice(0, MAX_FAILURE) ?? null, ...update };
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
