import { create } from '@bufbuild/protobuf';
import { DurationSchema } from '@bufbuild/protobuf/wkt';
import type { Secret } from '@shipkeep/domain';
import {
  type ActionRequest,
  ConfigureDatabaseSchema,
  ContainerSpecSchema,
  CreateContainerSchema,
  DatabaseEngine,
  EnsureNetworkSchema,
  EnsureVolumeSchema,
  PortMapping_Protocol,
  PullImageSchema,
  RemoveContainerSchema,
  RemoveVolumeSchema,
  RestartPolicy_Mode,
  RestoreDatabaseSchema,
  StartContainerSchema,
  StopContainerSchema,
} from '@shipkeep/proto-ts';

import type { RestoredArchive } from '../../backups/application/backup-restores';
import {
  environmentNetwork,
  routedEnvironmentNetwork,
} from '../../deployments/domain/container-plan';
import { parseImageReference, pinnedReference } from '../../deployments/domain/image-reference';
import type { Allocation } from '../../deployments/domain/pipeline';
import {
  type Database,
  type DatabasePlace,
  ENGINE_DATABASE,
  LAYER_BYTES,
} from '../domain/database';
import type { DatabaseStep } from '../domain/database-plan';
import type { EngineId } from '../domain/engine-catalogue';
import { engineId, engineRuntime } from '../domain/engine-runtime';

/** The engines as the agent's contract numbers them. */
const ENGINES: Readonly<Record<EngineId, DatabaseEngine>> = {
  postgresql: DatabaseEngine.POSTGRESQL,
  mysql: DatabaseEngine.MYSQL,
  mariadb: DatabaseEngine.MARIADB,
  redis: DatabaseEngine.REDIS,
  mongodb: DatabaseEngine.MONGODB,
};
export function agentEngine(engine: string): DatabaseEngine {
  return ENGINES[engineId(engine)];
}

/** An engine writes everything down before it stops; Docker kills it after this (ADR 0038). */
const STOP_SECONDS = 120n;

/** A database on its server, as its containers and its logins are made. */
export interface PlacedDatabase {
  readonly database: Pick<
    Database,
    | 'id'
    | 'environmentId'
    | 'name'
    | 'engine'
    | 'major'
    | 'image'
    | 'cpuMillis'
    | 'memoryBytes'
    | 'diskBytes'
  > &
    Partial<Pick<Database, 'createdDiskBytes'>>;
  readonly place: Pick<DatabasePlace, 'container' | 'volume' | 'volumeMade'>;
  /** Its environment's zone: `<database>.<zone>` is its address for its whole life. */
  readonly zone: string;
  readonly routed?: Allocation['routed'];
  /** It fills a volume beside the container that serves, and nobody is to find it. */
  readonly beside?: true;
  /**
   * Of a restore test: on a volume made to be thrown away, without a network, and never started
   * again by itself. Nobody is to reach it.
   */
  readonly scratch?: boolean;
}

/**
 * A step as the agent action it stands for (SPEC 3.3). No password is in a container's
 * specification: the logins travel in `ConfigureDatabase` and, where the engine asks for one,
 * `RestoreDatabase` alone. The engine's administrator has none that anyone knows, or one that travels
 * in the actions on the database alone.
 */
export function databaseAction(
  step: Exclude<DatabaseStep, 'restore'>,
  { database, place, zone, routed, beside, scratch = false }: PlacedDatabase,
  logins: readonly { readonly name: string; readonly password: Secret }[] = [],
  administrator?: Secret,
): ActionRequest['action'] {
  const { container } = place;
  const runtime = engineRuntime(database.engine);
  const sharedMemory = runtime.sharedMemoryBytes(database.memoryBytes);
  const image = parseImageReference(database.image);
  const imageRef = pinnedReference(image, image.digest ?? '');
  const network = routed
    ? routedEnvironmentNetwork(database.environmentId)
    : environmentNetwork(database.environmentId);
  const labels: Record<string, string> = scratch ? {} : { 'shipkeep.database': database.id };
  switch (step) {
    case 'network':
      return {
        case: 'ensureNetwork',
        value: create(EnsureNetworkSchema, { name: network, subnet: routed?.subnet ?? '' }),
      };
    case 'pull':
      return { case: 'pullImage', value: create(PullImageSchema, { imageRef }) };
    case 'volume':
      return {
        case: 'ensureVolume',
        value: create(EnsureVolumeSchema, {
          name: place.volume,
          labels,
          mustExist: place.volumeMade,
          scratch,
        }),
      };
    case 'stop':
      return stopAction(place);
    case 'remove':
      return removeAction(place);
    case 'create':
      return {
        case: 'createContainer',
        value: create(CreateContainerSchema, {
          spec: create(ContainerSpecSchema, {
            name: container,
            imageRef,
            databaseEngine: agentEngine(database.engine),
            env: [...runtime.env(ENGINE_DATABASE)],
            command: [
              ...runtime.command(
                database.memoryBytes,
                database.createdDiskBytes ?? database.diskBytes,
              ),
            ],
            ports: scratch
              ? []
              : [{ containerPort: runtime.port, hostPort: 0, protocol: PortMapping_Protocol.TCP }],
            mounts: [
              {
                containerPath: runtime.dataPath(database.major),
                source: { case: 'volumeName', value: place.volume },
              },
              ...(runtime.emptyPath === undefined
                ? []
                : [
                    {
                      containerPath: runtime.emptyPath,
                      source: {
                        case: 'tmpfs' as const,
                        value: { sizeBytes: 2n ** 20n, mode: 0o700 },
                      },
                    },
                  ]),
            ],
            resources: {
              cpuMillis: database.cpuMillis,
              memoryBytes: BigInt(database.memoryBytes),
              diskBytes: BigInt(LAYER_BYTES),
            },
            ...(sharedMemory === undefined ? {} : { shmBytes: BigInt(sharedMemory) }),
            labels,
            scratch,
            network: scratch ? '' : network,
            // A routed network has its names from the private network set, an ordinary one from
            // Docker. Both answer to the address, and to the name alone, as for an application.
            ...(routed
              ? { ipv4Address: routed.address, dnsSearch: zone }
              : {
                  networkAliases:
                    beside || scratch ? [] : [`${database.name}.${zone}`, database.name],
                }),
            // After a crash or a reboot it comes back without the control plane, unless it was
            // stopped: a stop outlives both.
            restartPolicy: {
              mode: scratch ? RestartPolicy_Mode.NEVER : RestartPolicy_Mode.ALWAYS,
            },
            stopTimeout: stopTimeout(),
          }),
        }),
      };
    case 'start':
      return {
        case: 'startContainer',
        value: create(StartContainerSchema, { containerId: container }),
      };
    case 'configure':
      return configureAction(database, place, logins, administrator);
  }
}

function stopTimeout() {
  return create(DurationSchema, { seconds: STOP_SECONDS });
}

/** Stops its container in its own time. */
export function stopAction({
  container,
}: Pick<DatabasePlace, 'container'>): ActionRequest['action'] {
  return {
    case: 'stopContainer',
    value: create(StopContainerSchema, { containerId: container, stopTimeout: stopTimeout() }),
  };
}

/** Removes its container, never its volume. */
export function removeAction({
  container,
}: Pick<DatabasePlace, 'container'>): ActionRequest['action'] {
  return {
    case: 'removeContainer',
    value: create(RemoveContainerSchema, { containerId: container }),
  };
}

/** Removes its volume with the data, on the confirmation signed for that volume. */
export function eraseAction(
  { volume }: Pick<DatabasePlace, 'volume'>,
  confirmation: Secret,
): ActionRequest['action'] {
  return {
    case: 'removeVolume',
    value: create(RemoveVolumeSchema, { name: volume, confirmationToken: confirmation.expose() }),
  };
}

/** Makes the logins of the engine exactly these, the newest first. */
export function configureAction(
  { engine }: Pick<Database, 'engine'>,
  { container }: Pick<DatabasePlace, 'container'>,
  logins: readonly { readonly name: string; readonly password: Secret }[],
  administrator?: Secret,
): ActionRequest['action'] {
  return {
    case: 'configureDatabase',
    value: create(ConfigureDatabaseSchema, {
      engine: agentEngine(engine),
      containerId: container,
      database: ENGINE_DATABASE,
      logins: logins.map(({ name, password }) => ({ name, password: password.expose() })),
      administratorPassword: administrator?.expose() ?? '',
    }),
  };
}

/**
 * Removes the volume of a restore test, which no confirmation is asked for. Its server checks that it
 * is one, and refuses any other.
 */
export function eraseScratchAction({
  volume,
}: Pick<DatabasePlace, 'volume'>): ActionRequest['action'] {
  return { case: 'removeVolume', value: create(RemoveVolumeSchema, { name: volume }) };
}

/**
 * Fills the database with the backup in that archive, under the application's login: the agent finds it
 * by itself where the engine lets it in without a password, and is given it elsewhere. Where only the
 * engine's administrator can, under that one.
 */
export function restoreAction(
  { engine }: Pick<Database, 'engine'>,
  { container }: Pick<DatabasePlace, 'container'>,
  archive: RestoredArchive,
  login: { readonly name: string; readonly password: Secret },
  administrator?: Secret,
): ActionRequest['action'] {
  return {
    case: 'restoreDatabase',
    value: create(RestoreDatabaseSchema, {
      engine: agentEngine(engine),
      containerId: container,
      database: ENGINE_DATABASE,
      ...archive,
      ...(engineRuntime(engine).restoresWithLogin
        ? { login: { name: login.name, password: login.password.expose() } }
        : {}),
      administratorPassword: administrator?.expose() ?? '',
    }),
  };
}
