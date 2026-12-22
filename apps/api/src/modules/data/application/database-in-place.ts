import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';
import type { ActionRequest } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { BackupRestores } from '../../backups/application/backup-restores';
import { RESTORE_STORE, type RestoreStore } from '../../backups/application/ports';
import type { Restore } from '../../backups/domain/restore';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { DatabaseApplications } from '../../deployments/application/database-applications';
import { WorkloadNetworks } from '../../deployments/application/workload-networks';
import type { LeftBehind, RedeployRefusal } from '../../deployments/domain/databases';
import type { StepOutcome } from '../../deployments/domain/pipeline';
import type { NodeView } from '../../deployments/domain/placement';
import { MAX_ACTION_LIFETIME_MS } from '../../fleet/domain/agent-action';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import { type Database, type DatabasePlace, operationKey } from '../domain/database';
import { restoredVolume, setAsideData } from '../domain/database-restore';
import { planBeside, planEviction, planRedeploy, planSwitch } from '../domain/database-switch';
import { engineRuntime } from '../domain/engine-runtime';

import { databaseAction, removeAction, restoreAction, stopAction } from './database-actions';
import {
  DATABASE_ACTIONS,
  DATABASE_LOGINS,
  DATABASE_PLACES,
  DATABASE_STORE,
  type DatabaseActions,
  type DatabaseLoginStore,
  type DatabasePlaces,
  type DatabaseStore,
  type LeavingContainer,
  loginInUse,
  type StoredDatabase,
} from './ports';

/** How long a server has for one step. */
const ACTION_LIFETIME_MS = 30 * 60_000;
/** What the columns of a failure hold. */
const MAX_FAILURE = 512;
type Round = 'continue' | 'wait' | 'done';

/** The keys of what fills the new volume, beside the database. */
const besideKey = (database: Pick<Database, 'id'>, { id }: Pick<Restore, 'id'>) =>
  `db:${database.id}:rs-${id}:`;
/** The keys of what ends a container that nothing uses any more. */
const leavingKey = (database: Pick<Database, 'id'>, { allocationId }: LeavingContainer) =>
  `db:${database.id}:al-${allocationId}:`;

/**
 * A restore in place (ADR 0038, section 7, M5.3b), one round at a time as `DatabaseRuns` runs them.
 * The backup goes into a new volume beside the database, which goes on. Then that volume takes over,
 * or the database comes back as it was. The applications that it left out of reach, on another
 * server without the private network, are deployed again beside it. The container nobody uses after that is ended, when its
 * server answers: that of a server which was lost still runs the old data until then.
 */
@Injectable()
export class DatabaseInPlace {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_PLACES) private readonly places: DatabasePlaces,
    @Inject(DATABASE_LOGINS) private readonly logins: DatabaseLoginStore,
    @Inject(DATABASE_ACTIONS) private readonly actions: DatabaseActions,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    @Inject(RESTORE_STORE) private readonly restores: RestoreStore,
    private readonly backups: BackupRestores,
    private readonly networks: WorkloadNetworks,
    private readonly applications: DatabaseApplications,
    private readonly events: DomainEventBus,
  ) {}

  /** The first part: nothing of the database changes. */
  async beside(stored: StoredDatabase, restore: Restore, now: Date): Promise<Round> {
    const { database } = stored;
    const { organizationId } = database;
    const place = await this.placeOf(restore.allocationId, restore.volumeId);
    if (place.nodeRemoved) return this.notRestored(stored, restore, SERVER_REMOVED, false, now);
    const prefix = besideKey(database, restore);
    const steps = await this.answered(organizationId, [place.nodeId], prefix, now);
    if (steps.get('volume')?.state === 'succeeded' && !place.volumeMade)
      await this.volumeMade(database, place, now);
    const node = (await this.nodes(organizationId)).get(place.nodeId);
    const decision = planBeside(
      {
        startedAt: restore.createdAt,
        restoresWhole: engineRuntime(database.engine).restoresWhole,
        serverSeenAt: node?.lastHeartbeatAt ?? null,
        steps,
      },
      now,
    );
    switch (decision.kind) {
      case 'wait':
        return 'wait';
      case 'fail':
        return this.notRestored(stored, restore, decision.failure, decision.soiled === true, now);
      case 'switch':
        return this.begin(stored, restore, place, now);
      case 'ask': {
        const key = `${prefix}${decision.key}`;
        if (decision.step !== 'restore') {
          const action = await this.action(decision.step, database, place, { beside: true });
          if (!action) return this.notRestored(stored, restore, NO_ADDRESS, false, now);
          await this.ask(database, place, key, action, now);
          return 'wait';
        }
        // Refused when its target no longer opens it, since the restore was asked.
        const archive = await this.backups
          .archive(organizationId, restore.backupId)
          .catch((error: unknown) => {
            if (error instanceof ConflictError) return error;
            throw error;
          });
        if (archive instanceof ConflictError) {
          const why = `The backup was not restored. ${archive.message}`;
          return this.notRestored(stored, restore, why, false, now);
        }
        const login = await loginInUse(this.logins, database);
        const administrator = await this.store.administrator(database);
        const action = restoreAction(database, place, archive, login, administrator);
        const actionId = await this.ask(database, place, key, action, now, MAX_ACTION_LIFETIME_MS);
        await this.restores.change(restore.id, { actionId }, now);
        return 'wait';
      }
    }
  }

  /** The new volume is whole: from here on the database is on it, unless it goes back. */
  private async begin(
    { database, place: previous }: StoredDatabase,
    restore: Restore,
    place: DatabasePlace,
    now: Date,
  ): Promise<Round> {
    const operation = database.operation + 1;
    const next = { state: 'switching', failure: null, operation } as const;
    if (!(await this.store.move(database, next, now))) return 'continue';
    await this.places.swap(
      database,
      previous,
      place,
      setAsideData(database.name, now, operation),
      now,
    );
    await this.restores.change(
      restore.id,
      {
        state: 'switching',
        previousAllocationId: previous.allocationId,
        previousVolumeId: previous.volumeId,
        resumes: database.state === 'running',
      },
      now,
    );
    await this.publish('restore_switching', database, restore, now, {
      from: database.state,
      nodeId: place.nodeId,
    });
    return 'continue';
  }

  /** The second part: the database stops, then starts on the new volume. */
  async switching(stored: StoredDatabase, restore: Restore, now: Date): Promise<Round> {
    const { database, place } = stored;
    const { organizationId } = database;
    const previous = await this.placeOf(restore.previousAllocationId, restore.previousVolumeId);
    const prefix = operationKey(database);
    const servers = [place, previous].flatMap((one) => (one.nodeRemoved ? [] : [one.nodeId]));
    const steps = await this.answered(organizationId, servers, prefix, now);
    const routes = await this.networks.routes([place.allocationId, previous.allocationId], now);
    const node = (await this.nodes(organizationId)).get(previous.nodeId);
    if (steps.get('old:stop')?.state === 'succeeded' && !restore.previousStopped)
      await this.restores.change(restore.id, { previousStopped: true }, now);
    const decision = planSwitch(
      {
        startedAt: database.operationAt,
        steps,
        routed: routes.get(place.allocationId),
        removed: place.nodeRemoved,
        replaced: {
          ran: restore.resumes,
          sameServer: previous.nodeId === place.nodeId,
          server: previous.nodeRemoved ? 'removed' : answers(node, now) ? 'answers' : 'away',
        },
      },
      now,
    );
    switch (decision.kind) {
      case 'wait':
        return 'wait';
      case 'ask': {
        const at = decision.previous ? previous : place;
        const routed = routes.get(at.allocationId);
        const step = decision.step === 'restore' ? 'configure' : decision.step;
        const action = await this.action(step, database, at, routed ? { routed } : {});
        // The environment keeps its names while it holds a database.
        if (!action) throw new Error('the environment of a database lost its names');
        await this.ask(database, at, `${prefix}${decision.key}`, action, now);
        return 'wait';
      }
      case 'done':
        return this.settle(stored, restore, { state: 'running', serves: place }, now);
      case 'undone': {
        const state = restore.resumes ? 'running' : 'stopped';
        const { failure } = decision;
        return this.settle(stored, restore, { state, serves: previous, failure }, now);
      }
      case 'failed': {
        const { failure, stays } = decision;
        const serves = stays ? place : previous;
        return this.settle(stored, restore, { state: 'failed', serves, failure }, now);
      }
    }
  }

  /**
   * The third part: the data serves. What the applications out of its reach serve is deployed again,
   * where the database is now, and the restore then says which of them did not follow.
   */
  async redeploying(stored: StoredDatabase, restore: Restore, now: Date): Promise<Round> {
    const { database, place } = stored;
    const { servedAt } = restore;
    if (!servedAt) throw new Error('a restore whose data serves does not say since when');
    const refused = new Map<string, RedeployRefusal>();
    for (;;) {
      const users = await this.applications.reaching(database, place, now);
      const decision = planRedeploy({ startedAt: servedAt, users, refused });
      if (decision.kind === 'deploy') {
        // One refused now is not asked again in this round: it is in the next, if others end.
        for (const id of decision.applications) {
          const why = await this.applications.deployAgain(database, id, now, 'restore');
          if (why !== undefined) refused.set(id, why);
        }
        continue;
      }
      // Meanwhile, what nothing uses any more goes.
      if (decision.kind === 'wait') {
        await this.evict(stored, now);
        return 'wait';
      }
      const { left } = decision;
      if (!left.length) {
        await this.restores.change(restore.id, { state: 'succeeded', endedAt: now }, now);
        await this.publish('restored', database, restore, now, { nodeId: place.nodeId });
        return 'continue';
      }
      const failure = leftText(left).slice(0, MAX_FAILURE);
      await this.restores.change(
        restore.id,
        { state: 'incomplete', failure, applications: left, endedAt: now },
        now,
      );
      await this.publish('restore_incomplete', database, restore, now, {
        nodeId: place.nodeId,
        applications: left.map(({ name }) => name).join(', '),
        reason: failure,
      });
      return 'continue';
    }
  }

  /** Ends the containers that nothing uses any more, one by one, where the server answers. */
  async evict(stored: StoredDatabase, now: Date): Promise<Round> {
    const { database, restore } = stored;
    let waiting = false;
    for (const container of await this.places.leaving(database.id)) {
      const { allocationId, nodeId, nodeRemoved } = container;
      // Nothing can be asked of it any more.
      if (nodeRemoved) {
        await this.places.left(allocationId, now);
        continue;
      }
      const prefix = leavingKey(database, container);
      const steps = await this.answered(database.organizationId, [nodeId], prefix, now);
      const node = (await this.nodes(database.organizationId)).get(nodeId);
      const decision = planEviction(steps, answers(node, now), now);
      if (decision.kind === 'gone') {
        await this.places.left(allocationId, now);
        await this.event('container_removed', database, now, {
          nodeId,
          container: container.container,
        });
        continue;
      }
      if (decision.kind === 'ask') {
        const action = decision.step === 'stop' ? stopAction(container) : removeAction(container);
        await this.ask(database, container, `${prefix}${decision.key}`, action, now);
      }
      // One that is away says hello once it is back, which runs this again.
      waiting ||= decision.kind !== 'later' || answers(node, now);
    }
    if (restore?.state === 'incomplete' && (await this.canFollow(stored, restore, now))) {
      const again = {
        state: 'redeploying',
        failure: null,
        applications: null,
        endedAt: null,
      } as const;
      await this.restores.change(restore.id, again, now);
      await this.publish('restore_resumed', database, restore, now, {});
      return 'continue';
    }
    return waiting ? 'wait' : 'done';
  }

  /**
   * Whether a server that did not answer keeps one application less from following than when the
   * restore ended: it answers again, or was removed from Shipkeep. Whatever else ran there, and
   * however many restores came since that application was left.
   */
  private async canFollow(
    { database, place }: StoredDatabase,
    { applications }: Restore,
    now: Date,
  ): Promise<boolean> {
    const kept = applications?.filter(({ reason }) => reason === 'server_away') ?? [];
    if (!kept.length) return false;
    const users = await this.applications.reaching(database, place, now);
    const held = new Set(
      users.filter(({ reaches, away }) => !reaches && away !== null).map(({ id }) => id),
    );
    return kept.some(({ id }) => !held.has(id));
  }

  /** The first part failed: the database is as it was, and what it left beside it goes. */
  private async notRestored(
    { database }: StoredDatabase,
    restore: Restore,
    why: string,
    soiled: boolean,
    now: Date,
  ): Promise<Round> {
    const failure = why.slice(0, MAX_FAILURE);
    await this.restores.change(restore.id, { state: 'failed', failure, soiled, endedAt: now }, now);
    if (restore.allocationId) await this.places.leave(restore.allocationId, now);
    await this.publish('restore_failed', database, restore, now, { reason: failure });
    return 'continue';
  }

  private async settle(
    { database, place }: StoredDatabase,
    restore: Restore,
    outcome: {
      readonly state: 'running' | 'stopped' | 'failed';
      /** Where the database is from now on: the other one goes. */
      readonly serves: DatabasePlace;
      readonly failure?: string;
    },
    now: Date,
  ): Promise<Round> {
    const { state, serves } = outcome;
    const failure = outcome.failure?.slice(0, MAX_FAILURE) ?? null;
    const to = { state, failure: state === 'failed' ? failure : null };
    if (!(await this.store.move(database, to, now))) return 'continue';
    if (serves !== place)
      await this.places.swap(database, place, serves, restoredVolume(restore), now);
    const other = serves === place ? restore.previousAllocationId : place.allocationId;
    if (other) await this.places.leave(other, now);
    if (failure === null) {
      // It serves: what is left is to see that its applications reach it.
      await this.restores.change(restore.id, { state: 'redeploying', servedAt: now }, now);
      await this.publish('restore_serving', database, restore, now, { nodeId: serves.nodeId });
      return 'continue';
    }
    await this.restores.change(restore.id, { state: 'failed', failure, endedAt: now }, now);
    const what = state === 'failed' ? 'failed' : 'restore_undone';
    await this.publish(what, database, restore, now, {
      from: 'switching',
      nodeId: serves.nodeId,
      reason: failure,
    });
    return 'continue';
  }

  private async placeOf(
    allocationId: string | null,
    volumeId: string | null,
  ): Promise<DatabasePlace> {
    const place =
      allocationId && volumeId ? await this.places.find(allocationId, volumeId) : undefined;
    // Neither goes before the restore ended: both are refused to whoever asks.
    if (!place) throw new Error('a restore lost its container or its volume');
    return place;
  }

  private async nodes(organizationId: string) {
    return new Map((await this.pipeline.nodes(organizationId)).map((node) => [node.id, node]));
  }

  /** What the steps under `prefix` answered, by the rest of their key. */
  private async answered(
    organizationId: string,
    nodeIds: readonly string[],
    prefix: string,
    now: Date,
  ): Promise<ReadonlyMap<string, StepOutcome>> {
    // A server that is away ends nothing itself: what it was asked too long ago ends here.
    for (const nodeId of new Set(nodeIds))
      await this.actions.expireOverdue(organizationId, nodeId, now);
    const steps = await this.pipeline.stepsUnder(prefix);
    return new Map([...steps].map(([key, outcome]) => [key.slice(prefix.length), outcome]));
  }

  /** Undefined when the environment's names no longer make an address. */
  private async action(
    step: Parameters<typeof databaseAction>[0],
    database: Database,
    place: DatabasePlace,
    on: Pick<Parameters<typeof databaseAction>[1], 'routed' | 'beside'>,
  ): Promise<ActionRequest['action'] | undefined> {
    const zone = await this.pipeline.zone(database.environmentId);
    if (zone === undefined) return undefined;
    const placed = { database, place, zone, ...on };
    if (step !== 'configure') return databaseAction(step, placed);
    const logins = await this.logins.list({ ...database, databaseId: database.id });
    return databaseAction(step, placed, logins, await this.store.administrator(database));
  }

  private async ask(
    { organizationId }: Pick<Database, 'organizationId'>,
    { nodeId }: Pick<DatabasePlace, 'nodeId'>,
    idempotencyKey: string,
    action: ActionRequest['action'],
    now: Date,
    lifetime = ACTION_LIFETIME_MS,
  ): Promise<string> {
    const { id } = await this.actions.enqueue(
      {
        organizationId,
        nodeId,
        idempotencyKey,
        action,
        deadline: new Date(now.getTime() + lifetime),
        actor: SYSTEM_ACTOR,
        underway: true,
      },
      now,
    );
    return id;
  }

  private async volumeMade(database: Database, place: DatabasePlace, now: Date): Promise<void> {
    if (!(await this.places.volumeMade(place.volumeId, now))) return;
    await this.events.publish([
      createEvent({
        type: 'volume.made',
        organizationId: database.organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'volume', id: place.volumeId },
        payload: {
          projectId: database.projectId,
          environmentId: database.environmentId,
          databaseId: database.id,
          name: place.volume,
          nodeId: place.nodeId,
        },
        occurredAt: now,
      }),
    ]);
  }

  private publish(
    what: string,
    database: Database,
    { backupId }: Restore,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    return this.event(what, database, now, { backupId, inPlace: true, ...payload });
  }

  private event(
    what: string,
    { id, organizationId, projectId, environmentId, name }: Database,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type: `database.${what}`,
        organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'database', id },
        payload: { projectId, environmentId, databaseId: id, name, ...payload },
        occurredAt: now,
      }),
    ]);
  }
}

/** One that is late for a moment still gets what it is asked. */
function answers(node: NodeView | undefined, now: Date): boolean {
  if (!node) return false;
  const status = observedStatus({ ...node, status: node.status as NodeStatus }, now);
  return status !== 'down' && status !== 'enrolling' && status !== 'removed';
}

function leftText(left: readonly LeftBehind[]): string {
  const names = left.map(({ name, message }) => `${name} (${message})`).join(', ');
  return `The restored data serves, and these applications do not reach it: ${names}. Deploy them once that is solved.`;
}

const SERVER_REMOVED = 'The server of the restored data was removed from Shipkeep.';
const NO_ADDRESS = 'The names of the environment or of its project no longer make an address.';
