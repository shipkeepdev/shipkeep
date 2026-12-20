import { randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, createEvent, NotFoundError, type Permission } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  PIPELINE_STORE,
  type PipelineStore,
  PRIVATE_ADDRESS_STORE,
  type PrivateAddressStore,
} from '../../deployments/application/ports';
import { WorkloadNetworks } from '../../deployments/application/workload-networks';
import { type NodeView, schedulableNodes } from '../../deployments/domain/placement';
import { onNetwork } from '../../deployments/domain/private-addresses';
import { dockerVolumeName } from '../../deployments/domain/volumes';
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
  type Database,
  databaseContainer,
  type DatabaseOperation,
  type DatabaseRequest,
  type DatabaseTarget,
  ENGINE_LOGIN,
  newDatabase,
  newerImage,
  newPassword,
  nextLogin,
  runsDatabases,
  VOLUME_NAME,
} from '../domain/database';
import { placeDatabase } from '../domain/database-placement';

import {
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
    @Inject(PRIVATE_ADDRESS_STORE) private readonly zones: PrivateAddressStore,
    private readonly networks: WorkloadNetworks,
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
    return this.scoped(context, 'deploy.run', target, async () => {
      const { organizationId } = target;
      const id = uuidv7();
      // One placement at a time per organization (SPEC 6), then the lock of renames: the address
      // given here is the one the environment keeps.
      await this.pipeline.lockPlacement(organizationId);
      await this.zones.lock(organizationId);
      const zone = await this.pipeline.zone(target.environmentId);
      if (zone === undefined) throw WITHOUT_ADDRESS();
      const now = clock();
      const nodes = await this.pipeline.nodes(organizationId);
      const networks = await this.networks.choose({ ...target, id }, nodes);
      const load = await this.pipeline.load(organizationId);
      const byName = new Map(nodes.map((node) => [node.name, node]));
      const given = nodes.find((node) => node.id === request.serverId);
      if (request.serverId !== undefined && !given) throw new NotFoundError('node');
      const server = byName.get(
        placeDatabase(
          { id, ...described },
          schedulableNodes(nodes, load, now).map((node) => ({
            ...onNetwork(node, networks.get(byName.get(node.name)?.id ?? '')),
            runsDatabases: runsDatabases(byName.get(node.name)?.facts['agent_version']),
          })),
          given?.name,
        ),
      ) as NodeView;

      const database: Database = {
        ...target,
        ...described,
        id,
        state: 'creating',
        failure: null,
        operation: 1,
        operationAt: now,
        previousImage: null,
        updateFailure: null,
        rotationCuts: false,
        rotationFailure: null,
        rotationProblem: null,
        createdAt: now,
        updatedAt: now,
      };
      const place = {
        allocationId: uuidv7(),
        nodeId: server.id,
        nodeName: server.name,
        nodeRemoved: false,
        container: databaseContainer(database),
        volume: dockerVolumeName(id, VOLUME_NAME),
        volumeMade: false,
      };
      await this.store.create(database, place);
      await this.logins.add(
        { ...target, databaseId: id },
        ENGINE_LOGIN,
        newPassword(randomBytes(32)),
        now,
      );
      await this.networks.give(
        { ...target, id },
        [{ id: place.allocationId, nodeId: server.id }],
        networks,
      );
      await this.publish('created', context, database, now, {
        engine: database.engine,
        major: database.major,
        nodeId: server.id,
      });
      await this.waker.wake(organizationId, id);
      const volume = { usedBytes: null, measuredAt: null };
      return view({ database, place, observed: null, volume }, zone);
    });
  }

  /**
   * Starts, stops, restarts or updates a database; its server does it after this answers. An update
   * replaces its container with the catalogue's newer image of the same major.
   */
  operate(
    context: SecurityContext,
    target: DatabaseTarget,
    id: string,
    operation: Exclude<DatabaseOperation, 'rotate' | 'delete'>,
    now = new Date(),
  ): Promise<DatabaseView> {
    return this.scoped(context, 'deploy.run', target, async () => {
      await this.store.lock(id);
      const { database, place } = await this.found(target, id);
      const state = ask(database.state, operation);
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
      await this.publish(`${operation}_requested`, context, database, now, {
        from: database.state,
        ...(image === null ? {} : { fromImage: database.image, toImage: image }),
      });
      await this.waker.wake(target.organizationId, id);
      return this.found(target, id);
    });
  }

  /**
   * Replaces the password of a database, and deploys the applications that use it again
   * (`planRotation`). One that did not finish goes on from where it stopped, without another
   * password. `immediately`, after a leak: every password there is stops working first.
   */
  rotate(
    context: SecurityContext,
    target: DatabaseTarget,
    id: string,
    immediately: boolean,
    now = new Date(),
  ): Promise<DatabaseView> {
    return this.scoped(context, 'deploy.run', target, async () => {
      const { database, place } = await this.found(target, id);
      const state = ask(database.state, 'rotate');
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
      if (immediately || logins.every(({ retiredAt }) => retiredAt === null))
        await this.logins.add(
          { ...target, databaseId: id },
          nextLogin(logins.map(({ name }) => name)),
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
      return databases.map((stored) => view(stored, zone, backups.get(stored.database.id)));
    });
  }

  private async found(target: DatabaseTarget, id: string): Promise<DatabaseView> {
    const stored = await this.store.find(target, id);
    if (!stored) throw new NotFoundError('database');
    const zone = await this.pipeline.zone(target.environmentId);
    return view(stored, zone, (await this.store.backups([id])).get(id));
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
    what: 'created' | `${DatabaseOperation}_requested`,
    context: SecurityContext,
    database: Database,
    now: Date,
    payload: Record<string, string>,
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
export function view(
  stored: StoredDatabase,
  zone: string | undefined,
  backup: DatabaseBackups = { lastSucceededAt: null, underway: false, schedule: null },
): DatabaseView {
  return { ...stored, address: `${stored.database.name}.${zone ?? 'internal'}`, backup };
}

const WITHOUT_ADDRESS = () =>
  new ConflictError(
    'environment_without_address',
    "A database is reached at <database>.<environment>.<project>.internal, and the name of this environment or its project's slug cannot be part of an address: each starts with a letter and has at most 40 lowercase letters, digits and hyphens. Rename it, then create the database.",
  );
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
