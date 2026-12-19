import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Inject, Injectable } from '@nestjs/common';
import {
  type ActionRequest,
  BackupVolumeSchema,
  DumpDatabaseSchema,
  type S3TargetSchema,
} from '@shipkeep/proto-ts';

import { agentEngine } from '../../data/application/database-actions';
import { DATABASE_STORE, type DatabaseStore } from '../../data/application/ports';
import { acceptsConnections, ENGINE_DATABASE } from '../../data/domain/database';
import {
  DEPLOYMENT_STORE,
  type DeploymentStore,
  VOLUME_STORE,
  type VolumeStore,
} from '../../deployments/application/ports';
import { volumeRemoval } from '../../deployments/domain/volume-removal';
import type { OwnedVolume } from '../../deployments/domain/volumes';
import type { Backup } from '../domain/backup';

/** What a backup copies, as it is now. */
export interface BackupSource {
  readonly nodeId: string;
  /** It is there to be copied: a database that accepts connections, a volume nobody deletes. */
  readonly running: boolean;
  /** A deployment is replacing what `pause` would freeze: the two never meet (ADR 0038). */
  readonly deploying: boolean;
  /** What its server is asked, with where the archive goes. */
  action(s3Target: MessageInitShape<typeof S3TargetSchema>): Promise<ActionRequest['action']>;
}

/**
 * The databases and the volumes that backups copy. Every method runs inside the caller's tenant
 * transaction.
 */
@Injectable()
export class BackupSources {
  constructor(
    @Inject(DATABASE_STORE) private readonly databases: DatabaseStore,
    @Inject(VOLUME_STORE) private readonly volumes: VolumeStore,
    @Inject(DEPLOYMENT_STORE) private readonly deployments: Pick<DeploymentStore, 'active'>,
  ) {}

  /** Keeps it as it is until the transaction ends. */
  async lock(backup: Backup): Promise<void> {
    if (backup.databaseId) await this.databases.lock(backup.databaseId);
    if (backup.volumeId) await this.volumes.lock(backup, backup.volumeId);
  }

  /** Undefined once it is deleted. */
  async of(backup: Backup, now: Date): Promise<BackupSource | undefined> {
    if (backup.subject === 'database') {
      const stored = backup.databaseId ? await this.databases.byId(backup.databaseId) : undefined;
      return (
        stored && {
          nodeId: stored.place.nodeId,
          running: acceptsConnections(stored.database.state) && !stored.place.nodeRemoved,
          deploying: false,
          action: async (s3Target) => ({
            case: 'dumpDatabase',
            value: create(DumpDatabaseSchema, {
              engine: agentEngine(stored.database.engine),
              containerId: stored.place.container,
              database: ENGINE_DATABASE,
              administratorPassword:
                (await this.databases.administrator(stored.database))?.expose() ?? '',
              s3Target,
            }),
          }),
        }
      );
    }
    const volume = backup.volumeId
      ? await this.volumes.find(backup.organizationId, backup.volumeId)
      : undefined;
    return (
      volume && {
        nodeId: volume.nodeId,
        running: copiable(volume, now),
        deploying: backup.pause && (await this.deploying(volume)),
        action: (s3Target) =>
          Promise.resolve({
            case: 'backupVolume',
            value: create(BackupVolumeSchema, {
              volume: volume.dockerName,
              pause: backup.pause,
              s3Target,
            }),
          }),
      }
    );
  }

  /** Whether a deployment holds the application of the volume. */
  async deploying({ application }: OwnedVolume): Promise<boolean> {
    return application !== null && (await this.deployments.active(application.id)) !== undefined;
  }
}

/** Whether its server has the volume, and keeps it. */
export function copiable(volume: OwnedVolume, now: Date): boolean {
  return (
    !volume.serverRemoved &&
    volume.madeAt !== null &&
    volumeRemoval(volume.removal, now)?.state !== 'requested'
  );
}
