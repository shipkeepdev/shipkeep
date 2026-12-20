import { randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, createEvent, NotFoundError, type Permission } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  agentsWithoutDatabases,
  ask,
  copyRunning,
  databaseBusy,
  type Database,
  type DatabaseOperation,
  type DatabaseRequest,
  type DatabaseSize,
  type DatabaseTarget,
  isUnderway,
  largerSize,
  newDatabase,
  newerImage,
  newPassword,
  nextLogin,
  resizedTo,
  runsDatabases,
  sameLimits,
  sameSize,
  sizeOf,
} from '../domain/database';

import { DatabaseCreation } from './database-creation';
import { DatabaseRestores } from './database-restores';
import {
  beingReplaced,
  DATABASE_LOGINS,
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  DATABASE_WAKER,
  type DatabaseBackups,
  type DatabaseLoginStore,
  type DatabaseStore,
  type DatabaseTransaction,
  type DatabaseWaker,
  type StoredDatabase,
  unrestored,
} from './ports';

/** A database as it is read: with its address, which it keeps for its whole life, and its backups. */
export interface DatabaseView extends StoredDatabase {
  readonly address: string;
  readonly backup: DatabaseBackups;
}

/**
 * Managed databases of an environment (ADR 0038, section 2). Creating one and every operation
 * follow the rule of a deployment (`deploy.run`: developers on unprotected environments only, SPEC
 * 7); reading needs `environment.read`. Nothing here returns a password.
 */
@Injectable()
export class DatabaseCommands {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_LOGINS) private readonly logins: DatabaseLoginStore,
    @Inject(DATABASE_TRANSACTION) private readonly transaction: DatabaseTransaction,
    @Inject(DATABASE_WAKER) private readonly waker: DatabaseWaker,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    private readonly creation: DatabaseCreation,
    private readonly restores: DatabaseRestores,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * Creates a database on the server given, or on the one placement chooses. Refused at once, with
   * nothing recorded, when no server can take it; what its server then refuses leaves it `failed`.
   */
  create(
    context: SecurityContext,
    target: DatabaseTarget,
    request: DatabaseRequest & { readonly serverId?: string },
    clock = () => new Date(),
  ): Promise<DatabaseView> {
    const described = newDatabase(request);
    const { serverId } = request;
    return this.scoped(context, 'deploy.run', target, async () => {
      const server = serverId === undefined ? {} : { serverId };
      const created = await this.creation.create(context, target, described, server, clock);
      return databaseView(created.stored, created.zone);
    });
  }

  /**
   * Starts, stops, restarts or updates a database; its server does it after this answers. An update
   * replaces its container with the catalogue's newer image of the same major. Starting one whose
   * restore failed restores it again.
   */
  operate(
    context: SecurityContext,
    target: DatabaseTarget,
    id: string,
    operation: Exclude<DatabaseOperation, 'resize' | 'rotate' | 'delete'>,
    now = new Date(),
  ): Promise<DatabaseView> {
    return this.scoped(context, 'deploy.run', target, async () => {
      await this.store.lock(id);
      const stored = await this.found(target, id);
      const { database, place } = stored;
      if (beingReplaced(stored)) throw databaseBusy(database.state);
      const state = ask(database.state, operation, unrestored(stored));
      if (place.nodeRemoved) throw SERVER_REMOVED();
      if (await this.store.copying(id)) throw copyRunning();
      if (operation !== 'stop') await this.assertAgent(target.organizationId, place.nodeId);
      const image = operation === 'update' ? newerImage(database) : null;
      if (operation === 'update' && image === null) throw UP_TO_DATE();
      const next = {
        state,
        failure: null,
        operation: database.operation + 1,
        ...(image === null ? {} : { image, previousImage: database.image, updateFailure: null }),
      };
      // Another operation came first: what it left is read again and refused as such.
      if (!(await this.store.move(database, next, now))) ask(state, operation);
      const again = state === 'restoring' ? await this.restores.again(stored, now) : {};
      const what = state === 'restoring' ? 'restore' : operation;
      await this.publish(`${what}_requested`, context, database, now, {
        from: database.state,
        ...(image === null ? {} : { fromImage: database.image, toImage: image }),
        ...again,
      });
      await this.waker.wake(target.organizationId, id);
      return this.found(target, id);
    });
  }

  /**
   * Gives a database another size, on its server (#814). Refused before anything stops when that
   * server has no room for it. Other limits take another container, which its server makes after this
   * answers, or with the next start of a database that does not run. The size of the disk is what
   * the server keeps for it: it changes at once, and nothing stops for it. The size it has already
   * changes nothing.
   */
  resize(
    context: SecurityContext,
    target: DatabaseTarget,
    id: string,
    change: Partial<DatabaseSize>,
    now = new Date(),
  ): Promise<DatabaseView> {
    return this.scoped(context, 'deploy.run', target, async () => {
      // One placement at a time per organization (SPEC 6): nothing else takes that room meanwhile.
      await this.pipeline.lockPlacement(target.organizationId);
      await this.store.lock(id);
      const stored = await this.found(target, id);
      const { database, place, volume } = stored;
      if (beingReplaced(stored) || isUnderway(database.state)) throw databaseBusy(database.state);
      if (place.nodeRemoved) throw SERVER_REMOVED();
      const size = resizedTo(database, volume.usedBytes, change);
      if (sameSize(database, size)) return stored;
      const again = database.state === 'running' && !sameLimits(database, size);
      if (again) {
        if (await this.store.copying(id)) throw copyRunning();
        await this.assertAgent(target.organizationId, place.nodeId);
      }
      await this.creation.assertRoom(stored, size, now);
      // What the engine read once, with its first start, stays as it was.
      const keeps = place.volumeMade && database.createdDiskBytes === null;
      const next = {
        size,
        resizeFailure: null,
        ...(keeps && size.diskBytes !== database.diskBytes
          ? { createdDiskBytes: database.diskBytes }
          : {}),
        ...(again
          ? {
              state: ask(database.state, 'resize'),
              failure: null,
              operation: database.operation + 1,
              previousSize: sizeOf(database),
            }
          : { state: database.state, failure: database.failure }),
      };
      if (!(await this.store.move(database, next, now))) throw databaseBusy();
      // It may go back: until it has ended, nothing else takes the room of either.
      await this.store.reserve(id, again ? largerSize(database, size) : size, now);
      const { cpuMillis, memoryBytes, diskBytes } = database;
      await this.publish(again ? 'resize_requested' : 'resized', context, database, now, {
        from: database.state,
        fromCpuMillis: cpuMillis,
        fromMemoryBytes: memoryBytes,
        fromDiskBytes: diskBytes,
        ...size,
      });
      if (again) await this.waker.wake(target.organizationId, id);
      return this.found(target, id);
    });
  }

  /**
   * Replaces the password of a database, and deploys the applications that use it again
   * (`planRotation`). One that did not finish goes on from where it stopped, without another
   * password. `immediately`, after a leak: every password there is stops working first. It also takes
   * the place of an ordinary rotation under way, which would leave the leaked one for a while.
   */
  rotate(
    context: SecurityContext,
    target: DatabaseTarget,
    id: string,
    immediately: boolean,
    now = new Date(),
  ): Promise<DatabaseView> {
    return this.scoped(context, 'deploy.run', target, async () => {
      // A restore in place gives the new volume the logins there are: none changes meanwhile.
      await this.store.lock(id);
      const stored = await this.found(target, id);
      const { database, place } = stored;
      if (beingReplaced(stored)) throw databaseBusy(database.state);
      const cuts = immediately && database.state === 'rotating' && !database.rotationCuts;
      const state = cuts ? 'rotating' : ask(database.state, 'rotate');
      if (place.nodeRemoved) throw SERVER_REMOVED();
      await this.assertAgent(target.organizationId, place.nodeId);
      const next = {
        state,
        failure: null,
        operation: database.operation + 1,
        rotationCuts: immediately,
        rotationFailure: null,
        rotationProblem: null,
      };
      if (!(await this.store.move(database, next, now))) ask(state, 'rotate');
      const logins = await this.logins.list({ ...target, databaseId: id });
      // The engine may know the one that was never given: it goes with the others.
      if (cuts) await this.logins.forget({ ...target, databaseId: id }, 'pending');
      if (immediately || logins.every(({ retiredAt }) => retiredAt === null))
        await this.logins.add(
          { ...target, databaseId: id },
          nextLogin(
            database.engine,
            logins.map(({ name }) => name),
          ),
          newPassword(randomBytes(32)),
          now,
          true,
        );
      await this.publish('rotate_requested', context, database, now, {
        immediately: String(immediately),
      });
      await this.waker.wake(target.organizationId, id);
      return this.found(target, id);
    });
  }

  get(context: SecurityContext, target: DatabaseTarget, id: string): Promise<DatabaseView> {
    return this.scoped(context, 'environment.read', target, () => this.found(target, id));
  }

  list(context: SecurityContext, target: DatabaseTarget): Promise<DatabaseView[]> {
    return this.scoped(context, 'environment.read', target, async () => {
      const zone = await this.pipeline.zone(target.environmentId);
      const databases = await this.store.list(target);
      const backups = await this.store.backups(databases.map(({ database }) => database.id));
      return databases.map((stored) => databaseView(stored, zone, backups.get(stored.database.id)));
    });
  }

  private async found(target: DatabaseTarget, id: string): Promise<DatabaseView> {
    const stored = await this.store.find(target, id);
    if (!stored) throw new NotFoundError('database');
    const zone = await this.pipeline.zone(target.environmentId);
    return databaseView(stored, zone, (await this.store.backups([id])).get(id));
  }

  /** An agent older than the one that created it, after a restore for example, is asked nothing. */
  private async assertAgent(organizationId: string, nodeId: string): Promise<void> {
    const node = (await this.pipeline.nodes(organizationId)).find(({ id }) => id === nodeId);
    if (node && !runsDatabases(node.facts['agent_version']))
      throw agentsWithoutDatabases([node.name]);
  }

  private scoped<T>(
    context: SecurityContext,
    permission: Exclude<Permission, 'profile.read'>,
    target: DatabaseTarget,
    work: () => Promise<T>,
  ): Promise<T> {
    const { organizationId, projectId, environmentId } = target;
    const scope = { organizationId, projectId, environmentId };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, scope);
        return this.transaction.runTenant(organizationId, work);
      },
      { permission, target: scope },
    );
  }

  private publish(
    what: `${DatabaseOperation | 'restore'}_requested` | 'resized',
    context: SecurityContext,
    database: Database,
    now: Date,
    payload: Readonly<Record<string, string | number>>,
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type: `database.${what}`,
        organizationId: database.organizationId,
        actor: resourceActor(context),
        target: { type: 'database', id: database.id },
        payload: {
          projectId: database.projectId,
          environmentId: database.environmentId,
          databaseId: database.id,
          name: database.name,
          ...payload,
        },
        occurredAt: now,
      }),
    ]);
  }
}

/** The environment keeps the names of its zone while it holds a database. */
export function databaseView(
  stored: StoredDatabase,
  zone: string | undefined,
  backup: DatabaseBackups = {
    lastSucceededAt: null,
    underway: false,
    schedule: null,
    tests: { last: null, lastPassedAt: null, failing: false },
  },
): DatabaseView {
  return { ...stored, address: `${stored.database.name}.${zone ?? 'internal'}`, backup };
}

const UP_TO_DATE = () =>
  new ConflictError(
    'database_up_to_date',
    'The database already runs the newest image that this control plane offers for its version.',
  );
const SERVER_REMOVED = () =>
  new ConflictError(
    'database_server_removed',
    'The server that holds the data of this database was removed, so the database cannot run.',
  );
