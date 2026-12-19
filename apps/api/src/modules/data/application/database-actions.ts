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
  RestartPolicy_Mode,
  StartContainerSchema,
  StopContainerSchema,
} from '@shipkeep/proto-ts';

import {
  environmentNetwork,
  routedEnvironmentNetwork,
} from '../../deployments/domain/container-plan';
import { parseImageReference, pinnedReference } from '../../deployments/domain/image-reference';
import type { Allocation } from '../../deployments/domain/pipeline';
import {
  type Database,
  DATABASE_PORT,
  type DatabasePlace,
  dataPath,
  ENGINE_DATABASE,
  LAYER_BYTES,
  sharedMemoryBytes,
} from '../domain/database';
import type { DatabaseStep } from '../domain/database-plan';

/** PostgreSQL writes everything down before it stops; Docker kills it after this (ADR 0038). */
const STOP_SECONDS = 120n;

/** A database on its server, as its containers and its logins are made. */
export interface PlacedDatabase {
  readonly database: Database;
  readonly place: DatabasePlace;
  /** Its environment's zone: `<database>.<zone>` is its address for its whole life. */
  readonly zone: string;
  readonly routed?: Allocation['routed'];
}

/**
 * A step as the agent action it stands for (SPEC 3.3). No password is in a container's
 * specification: PostgreSQL's administrator gets a random one that nobody knows, and the logins
 * travel in `ConfigureDatabase` alone.
 */
export function databaseAction(
  step: DatabaseStep,
  { database, place, zone, routed }: PlacedDatabase,
  logins: readonly { readonly name: string; readonly password: Secret }[] = [],
): ActionRequest['action'] {
  const { container } = place;
  const image = parseImageReference(database.image);
  const imageRef = pinnedReference(image, image.digest ?? '');
  const network = routed
    ? routedEnvironmentNetwork(database.environmentId)
    : environmentNetwork(database.environmentId);
  const stopTimeout = create(DurationSchema, { seconds: STOP_SECONDS });
  const labels = { 'shipkeep.database': database.id };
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
        }),
      };
    case 'stop':
      return {
        case: 'stopContainer',
        value: create(StopContainerSchema, { containerId: container, stopTimeout }),
      };
    case 'remove':
      return {
        case: 'removeContainer',
        value: create(RemoveContainerSchema, { containerId: container }),
      };
    case 'create':
      return {
        case: 'createContainer',
        value: create(CreateContainerSchema, {
          spec: create(ContainerSpecSchema, {
            name: container,
            imageRef,
            databaseEngine: DatabaseEngine.POSTGRESQL,
            env: [
              // Read once, when the volume is empty: the kernel answers another value each time.
              { name: 'POSTGRES_PASSWORD_FILE', value: '/proc/sys/kernel/random/uuid' },
              { name: 'POSTGRES_DB', value: ENGINE_DATABASE },
            ],
            ports: [
              { containerPort: DATABASE_PORT, hostPort: 0, protocol: PortMapping_Protocol.TCP },
            ],
            mounts: [
              {
                containerPath: dataPath(database.major),
                source: { case: 'volumeName', value: place.volume },
              },
            ],
            resources: {
              cpuMillis: database.cpuMillis,
              memoryBytes: BigInt(database.memoryBytes),
              diskBytes: BigInt(LAYER_BYTES),
            },
            shmBytes: BigInt(sharedMemoryBytes(database.memoryBytes)),
            labels,
            network,
            // A routed network has its names from the private network set, an ordinary one from
            // Docker. Both answer to the address, and to the name alone, as for an application.
            ...(routed
              ? { ipv4Address: routed.address, dnsSearch: zone }
              : { networkAliases: [`${database.name}.${zone}`, database.name] }),
            // After a crash or a reboot it comes back without the control plane, unless it was
            // stopped: a stop outlives both.
            restartPolicy: { mode: RestartPolicy_Mode.ALWAYS },
            stopTimeout,
          }),
        }),
      };
    case 'start':
      return {
        case: 'startContainer',
        value: create(StartContainerSchema, { containerId: container }),
      };
    case 'configure':
      return configureAction(place, logins);
  }
}

/** Makes the logins of the engine exactly these. */
export function configureAction(
  { container }: Pick<DatabasePlace, 'container'>,
  logins: readonly { readonly name: string; readonly password: Secret }[],
): ActionRequest['action'] {
  return {
    case: 'configureDatabase',
    value: create(ConfigureDatabaseSchema, {
      engine: DatabaseEngine.POSTGRESQL,
      containerId: container,
      database: ENGINE_DATABASE,
      logins: logins.map(({ name, password }) => ({ name, password: password.expose() })),
    }),
  };
}
