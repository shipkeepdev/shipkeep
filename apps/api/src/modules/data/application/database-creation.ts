import { randomBytes } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { ConflictError, createEvent, NotFoundError } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { RESTORE_STORE, type RestoreStore } from '../../backups/application/ports';
import type { Backup } from '../../backups/domain/backup';
import type { Restore } from '../../backups/domain/restore';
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
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import {
  type Database,
  databaseContainer,
  type DatabaseSize,
  type DatabaseTarget,
  ENGINE_LOGIN,
  type NewDatabase,
  newPassword,
  runsDatabases,
  VOLUME_NAME,
} from '../domain/database';
import { assertRoomToGrow, placeDatabase } from '../domain/database-placement';
import { engineRuntime } from '../domain/engine-runtime';
import { unfitFor } from '../domain/image-requirements';

import {
  DATABASE_LOGINS,
  DATABASE_STORE,
  DATABASE_WAKER,
  type DatabaseLoginStore,
  type DatabaseStore,
  type DatabaseWaker,
  type StoredDatabase,
} from './ports';

/**
 * Records a new database with its place, its volume and its login, empty or to be filled with a
 * backup. In the tenant transaction of a caller who checked the permissions.
 */
@Injectable()
export class DatabaseCreation {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_LOGINS) private readonly logins: DatabaseLoginStore,
    @Inject(DATABASE_WAKER) private readonly waker: DatabaseWaker,
    @Inject(RESTORE_STORE) private readonly restores: RestoreStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    @Inject(PRIVATE_ADDRESS_STORE) private readonly zones: PrivateAddressStore,
    private readonly networks: WorkloadNetworks,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * One placement at a time per organization (SPEC 6), then the lock of renames: the address given
   * here is the one the environment keeps. Taken before a backup's, which comes after everywhere.
   */
  async lock(organizationId: string): Promise<void> {
    await this.pipeline.lockPlacement(organizationId);
    await this.zones.lock(organizationId);
  }

  /** On the server given, or on the one placement chooses. Returns it with its zone. */
  async create(
    context: SecurityContext,
    target: DatabaseTarget,
    described: NewDatabase,
    { serverId, backup }: { readonly serverId?: string; readonly backup?: Backup },
    clock: () => Date,
  ): Promise<{ stored: StoredDatabase; zone: string }> {
    const { organizationId } = target;
    const id = uuidv7();
    await this.lock(organizationId);
    const zone = await this.pipeline.zone(target.environmentId);
    if (zone === undefined) throw WITHOUT_ADDRESS();
    const now = clock();
    const { server, give } = await this.choose({ ...target, ...described, id }, serverId, now);

    const database: Database = {
      ...target,
      ...described,
      id,
      state: backup ? 'restoring' : 'creating',
      failure: null,
      operation: 1,
      operationAt: now,
      previousImage: null,
      updateFailure: null,
      createdDiskBytes: null,
      previousSize: null,
      resizeFailure: null,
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
      volumeId: uuidv7(),
      volume: dockerVolumeName(id, VOLUME_NAME),
      volumeMade: false,
    };
    const administrator = engineRuntime(database.engine).administered
      ? newPassword(randomBytes(32))
      : undefined;
    await this.store.create(database, place, administrator);
    await this.logins.add(
      { ...target, databaseId: id },
      ENGINE_LOGIN,
      newPassword(randomBytes(32)),
      now,
    );
    await give(place.allocationId);
    const restore = backup ? await this.restore(database, place.volumeId, backup.id, now) : null;
    await this.events.publish([
      createEvent({
        type: 'database.created',
        organizationId,
        actor: resourceActor(context),
        target: { type: 'database', id },
        payload: {
          projectId: target.projectId,
          environmentId: target.environmentId,
          databaseId: id,
          name: database.name,
          engine: database.engine,
          major: database.major,
          nodeId: server.id,
          ...(backup ? { backupId: backup.id } : {}),
        },
        occurredAt: now,
      }),
    ]);
    await this.waker.wake(organizationId, id);
    const volume = { usedBytes: null, measuredAt: null };
    const stored = { database, place, observed: null, volume, restore, formerServers: [] };
    return { stored, zone };
  }

  /**
   * The server given, or the one placement chooses for a database of that size, beside all it holds
   * already. `give` then gives the container recorded there its address, if it has one.
   */
  async choose(
    database: DatabaseTarget &
      Parameters<typeof placeDatabase>[0] &
      Pick<Database, 'engine' | 'major'>,
    serverId: string | undefined,
    now: Date,
  ): Promise<{ server: NodeView; give: (allocationId: string) => Promise<void> }> {
    const { organizationId, projectId, environmentId, id } = database;
    const workload = { organizationId, projectId, environmentId, id };
    const nodes = await this.pipeline.nodes(organizationId);
    const networks = await this.networks.choose(workload, nodes);
    const load = await this.pipeline.load(organizationId);
    const byName = new Map(nodes.map((node) => [node.name, node]));
    const given = nodes.find((node) => node.id === serverId);
    if (serverId !== undefined && !given) throw new NotFoundError('node');
    const server = byName.get(
      placeDatabase(
        database,
        schedulableNodes(nodes, load, now).map((node) => ({
          ...onNetwork(node, networks.get(byName.get(node.name)?.id ?? '')),
          runsDatabases: runsDatabases(byName.get(node.name)?.facts['agent_version']),
          unfit: unfitFor(database, byName.get(node.name)?.facts ?? {}),
        })),
        given?.name,
      ),
    ) as NodeView;
    const give = (allocationId: string) =>
      this.networks.give(workload, [{ id: allocationId, nodeId: server.id }], networks);
    return { server, give };
  }

  /**
   * Refuses another size for a database when its server has no room for it, beside all it holds: the
   * database never moves. Under `lockPlacement`, like a placement.
   */
  async assertRoom(
    { database, place, volume }: StoredDatabase,
    size: DatabaseSize,
    now: Date,
  ): Promise<void> {
    const { organizationId } = database;
    const nodes = await this.pipeline.nodes(organizationId);
    const load = await this.pipeline.load(organizationId);
    const server = schedulableNodes(nodes, load, now).find(({ name }) => name === place.nodeName);
    const { usedBytes } = volume;
    assertRoomToGrow(database, size, { id: place.volumeId, usedBytes }, server, place.nodeName);
  }

  /**
   * Records that the backup goes into that volume, which holds nothing: that of the container
   * `allocationId`, beside the one that serves, for a restore in place.
   */
  async restore(
    { id: databaseId, organizationId, projectId, environmentId }: Database,
    volumeId: string,
    backupId: string,
    now: Date,
    { id = uuidv7(), allocationId }: { readonly id?: string; readonly allocationId?: string } = {},
  ): Promise<Restore> {
    const restore: Restore = {
      id,
      organizationId,
      projectId,
      environmentId,
      backupId,
      databaseId,
      applicationId: null,
      deploymentId: null,
      volumeId,
      volumeName: VOLUME_NAME,
      inPlace: allocationId !== undefined,
      state: 'restoring',
      failure: null,
      applications: null,
      soiled: false,
      actionId: null,
      allocationId: allocationId ?? null,
      previousAllocationId: null,
      previousVolumeId: null,
      resumes: false,
      previousStopped: false,
      servedAt: null,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    };
    await this.restores.insert(restore);
    return restore;
  }
}

const WITHOUT_ADDRESS = () =>
  new ConflictError(
    'environment_without_address',
    "A database is reached at <database>.<environment>.<project>.internal, and the name of this environment or its project's slug cannot be part of an address: each starts with a letter and has at most 40 lowercase letters, digits and hyphens. Rename it, then create the database.",
  );
