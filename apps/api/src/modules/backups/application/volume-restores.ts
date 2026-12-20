import { create } from '@bufbuild/protobuf';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  type Actor,
  ConflictError,
  createEvent,
  type DomainEvent,
  NotFoundError,
  type Secret,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';
import { type ActionRequest, RestoreVolumeSchema } from '@shipkeep/proto-ts';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { APPLICATION_STORE, type ApplicationStore } from '../../apps/application/ports';
import type { Application } from '../../apps/domain/application';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import { agentsWithoutDatabases, runsDatabases } from '../../data/domain/database';
import {
  DEPLOYMENT_STORE,
  DEPLOYMENT_WAKER,
  type DeploymentStore,
  type DeploymentWaker,
  PIPELINE_STORE,
  type PipelineStore,
  VOLUME_STORE,
  type VolumeStore,
} from '../../deployments/application/ports';
import { ApplicationVolumes } from '../../deployments/application/application-volumes';
import {
  type RestoringVolumes,
  VolumeRestoring,
} from '../../deployments/application/volume-restoring';
import { applicationInMaintenance, inMaintenance } from '../../deployments/domain/maintenance';
import {
  deploymentInProgress,
  type DeploymentRecord,
  type Release,
  rollbackDraft,
} from '../../deployments/domain/release';
import {
  declaredSizes,
  dockerVolumeName,
  restoredSet,
  type RestoredVolume,
} from '../../deployments/domain/volumes';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import type { VolumeBackup } from '../domain/backup';
import type { Restore } from '../domain/restore';
import {
  beside,
  deploymentFailed,
  RestoreNeedsDeployError,
  restoringServer,
  type VolumeRestoreRequest,
} from '../domain/volume-restore';

import { BackupAccess } from './backup-access';
import { backupEvent } from './backup-requests';
import { BackupRestores } from './backup-restores';
import {
  type BackedUpEnvironment,
  RESTORE_STORE,
  type RestoreChange,
  type RestoreStore,
} from './ports';
import { VolumeSchedules } from './volume-schedules';

/** The path of an application, as the API names it. */
export interface RestoredApplication extends BackedUpEnvironment {
  readonly applicationId: string;
}
/** The restores one answer lists: the last ones. */
const MAX_LISTED = 50;

/**
 * The volumes of an application restored in place (ADR 0038, section 7), on their server or on
 * another one, which is how an application with volumes moves. The data goes into new volumes, then
 * a `recreate` deployment of the release that serves starts the application on them. Until then
 * nothing changes; afterwards the previous volumes are kept, detached, and named with the date.
 */
@Injectable()
export class VolumeRestores implements RestoringVolumes, OnModuleInit {
  constructor(
    @Inject(RESTORE_STORE) private readonly store: RestoreStore,
    @Inject(APPLICATION_STORE) private readonly applications: ApplicationStore,
    @Inject(DEPLOYMENT_STORE) private readonly deployments: DeploymentStore,
    @Inject(DEPLOYMENT_WAKER) private readonly waker: DeploymentWaker,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    @Inject(VOLUME_STORE) private readonly volumes: Pick<VolumeStore, 'ofApplication'>,
    private readonly applicationVolumes: ApplicationVolumes,
    private readonly restoring: VolumeRestoring,
    private readonly backups: BackupRestores,
    private readonly confirmations: ConfirmationVerifier,
    private readonly access: BackupAccess,
    private readonly schedules: VolumeSchedules,
    private readonly events: DomainEventBus,
  ) {}

  onModuleInit(): void {
    this.restoring.use(this);
    this.events.subscribe((event) => this.onEvent(event));
  }

  /**
   * Records the new volumes and queues the deployment, on a confirmation of the application's typed
   * name. It takes the permission to delete a volume, since the application leaves its data, the one
   * to deploy, and the one to deploy where each backup comes from: whoever may only read production
   * could otherwise take its data elsewhere.
   */
  restore(
    context: SecurityContext,
    path: RestoredApplication,
    request: VolumeRestoreRequest,
    confirmation: Secret,
    now = new Date(),
  ): Promise<{ deployment: DeploymentRecord; restores: Restore[] }> {
    return this.access.run(context, 'volume.delete', path, async () => {
      if (!(await this.access.allows(context, 'deploy.run', path)))
        throw new RestoreNeedsDeployError();
      const application = await this.locked(path);
      const source = await this.source(application);
      const stored = await this.volumes.ofApplication(application.id);
      const nodeId = restoringServer(source.config, stored, request);
      await this.assertServer(application.organizationId, nodeId, now);
      // Each stays, with its target, until the restore that reads it has ended.
      const backups: { name: string; backup: VolumeBackup }[] = [];
      for (const { name, backupId } of request.volumes)
        backups.push({ name, backup: await this.backup(context, path, backupId) });
      const confirmationId = await this.confirmations.consume(
        confirmation,
        {
          organizationId: application.organizationId,
          action: 'volume.restore',
          target: application.id,
        },
        context.userId,
        now,
      );

      const draft = rollbackDraft(source);
      const release = await this.deployments.copyRelease(source, context.userId, now);
      const deployment =
        release && (await this.deployments.queue(release, draft, 'restore', context.userId, now));
      if (!deployment) throw deploymentInProgress();
      const actor = resourceActor(context);
      const restores = await this.record(
        application,
        source,
        deployment,
        nodeId,
        backups,
        actor,
        now,
      );
      await this.publish(application, release, deployment, actor, now, {
        restoreOf: source.number,
        confirmationId,
        nodeId,
        volumes: backups.map(({ name }) => name).join(','),
      });
      // Where the data comes from too: whoever reads its audit log sees where it went.
      await this.events.publish(
        backups.map(({ backup }) =>
          backupEvent('backup_restore_requested', backup, actor, now, {
            intoApplicationId: application.id,
            intoProjectId: application.projectId,
            intoEnvironmentId: application.environmentId,
            deploymentId: deployment.id,
          }),
        ),
      );
      await this.waker.wake(application.organizationId, deployment.id);
      return { deployment, restores };
    });
  }

  list(
    context: SecurityContext,
    { applicationId, ...target }: RestoredApplication,
  ): Promise<Restore[]> {
    return this.access.run(context, 'environment.read', target, async () => {
      if (!(await this.applications.find(target, applicationId)))
        throw new NotFoundError('application');
      return this.store.ofApplication(applicationId, MAX_LISTED);
    });
  }

  /** Nobody deploys it, changes it or deletes it until the transaction ends. */
  private async locked({ applicationId, ...target }: RestoredApplication): Promise<Application> {
    const found = await this.applications.find(target, applicationId);
    if (!found || !(await this.applications.lock(found))) throw new NotFoundError('application');
    const running = await this.deployments.active(found.id);
    if (running) throw deploymentInProgress(running.state);
    return found;
  }

  /** The release that serves, or the last one that did of an application that is stopped. */
  private async source({ id }: Application): Promise<Release> {
    const serving = await this.deployments.serving(id);
    if (inMaintenance(serving)) throw applicationInMaintenance();
    const last =
      serving ?? (await this.deployments.list(id)).find(({ state }) => state === 'succeeded');
    const release = last && (await this.deployments.release(id, last.releaseId));
    if (!release)
      throw new ConflictError(
        'application_never_deployed',
        'This application was never deployed: deploy it once, then restore its data.',
      );
    return release;
  }

  private async assertServer(organizationId: string, nodeId: string, now: Date): Promise<void> {
    const node = (await this.pipeline.nodes(organizationId)).find(({ id }) => id === nodeId);
    if (!node) throw new NotFoundError('node');
    const status = observedStatus({ ...node, status: node.status as NodeStatus }, now);
    if (status !== 'ready')
      throw new ConflictError(
        'server_unreachable',
        `The server ${node.name} is not ready: a restore needs it connected.`,
      );
    // The same release of the agent brought both.
    if (!runsDatabases(node.facts['agent_version'])) throw agentsWithoutDatabases([node.name]);
  }

  private async backup(
    context: SecurityContext,
    { organizationId, projectId, environmentId }: RestoredApplication,
    backupId: string,
  ): Promise<VolumeBackup> {
    // One they may not deploy is hidden, as its environment may be, its state too.
    return this.backups.restorable({ organizationId }, backupId, 'volume', async (backup) => {
      const elsewhere = backup.projectId !== projectId || backup.environmentId !== environmentId;
      if (elsewhere && !(await this.access.allows(context, 'deploy.run', backup)))
        throw new NotFoundError('backup');
    });
  }

  /** The new volumes, beside those there are, and what fills each. */
  private async record(
    application: Application,
    { config }: Release,
    deployment: DeploymentRecord,
    nodeId: string,
    backups: readonly { readonly name: string; readonly backup: VolumeBackup }[],
    actor: Actor,
    now: Date,
  ): Promise<Restore[]> {
    const { organizationId, projectId, environmentId, id: applicationId } = application;
    const sizes = declaredSizes(config);
    const made = backups.map(({ name, backup }) => ({ name, backup, volumeId: uuidv7() }));
    await this.applicationVolumes.add(
      application,
      made.map(({ name, backup, volumeId }) => ({
        id: volumeId,
        name: beside(name, volumeId),
        nodeId,
        // The server may hold the previous one, whose name in Docker follows from the file.
        dockerName: dockerVolumeName(applicationId, volumeId.slice(-12)),
        sizeBytes: sizes.get(name) ?? backup.diskBytes,
      })),
      actor,
      now,
    );
    const restores = made.map(({ name, backup, volumeId }): Restore => ({
      id: uuidv7(),
      organizationId,
      projectId,
      environmentId,
      backupId: backup.id,
      databaseId: null,
      applicationId,
      deploymentId: deployment.id,
      volumeId,
      volumeName: name,
      inPlace: true,
      state: 'restoring',
      failure: null,
      applications: null,
      soiled: false,
      allocationId: null,
      previousAllocationId: null,
      previousVolumeId: null,
      resumes: false,
      previousStopped: false,
      servedAt: null,
      actionId: null,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    }));
    for (const restore of restores) await this.store.insert(restore);
    return restores;
  }

  /** What the pipeline asks, in its own transaction (RestoringVolumes). */
  async of(deploymentId: string): Promise<RestoredVolume[]> {
    return (await this.store.ofDeployment(deploymentId)).flatMap((restore) =>
      restore.volumeId
        ? [
            {
              restoreId: restore.id,
              name: restore.volumeName,
              volumeId: restore.volumeId,
              restored: restore.state !== 'restoring',
            },
          ]
        : [],
    );
  }

  async action(restoreId: string, volume: string): Promise<ActionRequest['action']> {
    const restore = await this.store.byId(restoreId);
    if (!restore) throw new NotFoundError('restore');
    const archive = await this.backups.archive(restore.organizationId, restore.backupId);
    return { case: 'restoreVolume', value: create(RestoreVolumeSchema, { volume, ...archive }) };
  }

  asked(restoreId: string, actionId: string, now: Date): Promise<void> {
    return this.store.change(restoreId, { actionId }, now);
  }

  /** Every volume holds its backup. */
  async restored(deploymentId: string, now: Date): Promise<void> {
    const filled = (await this.store.ofDeployment(deploymentId)).filter(
      ({ endedAt, state }) => !endedAt && state === 'restoring',
    );
    await this.move(deploymentId, () => ({ state: 'switching' }), now);
    await this.filled(deploymentId, filled, now);
  }

  /** Those whose server wrote the whole backup, audited as `volume.restore_filled`, one for each. */
  private async filled(deploymentId: string, filled: readonly Restore[], now: Date): Promise<void> {
    await this.events.publish(
      filled.flatMap((restore) =>
        restore.volumeId
          ? [
              createEvent({
                type: 'volume.restore_filled',
                organizationId: restore.organizationId,
                actor: SYSTEM_ACTOR,
                target: { type: 'volume', id: restore.volumeId },
                payload: {
                  projectId: restore.projectId,
                  environmentId: restore.environmentId,
                  applicationId: restore.applicationId,
                  restoreId: restore.id,
                  deploymentId,
                  backupId: restore.backupId,
                },
                occurredAt: now,
              }),
            ]
          : [],
      ),
    );
  }

  succeeded(deploymentId: string, previous: ReadonlyMap<string, string>, now: Date): Promise<void> {
    return this.move(
      deploymentId,
      (id) => ({
        state: 'succeeded',
        previousVolumeId: previous.get(id) ?? null,
        endedAt: now,
      }),
      now,
    );
  }

  private async move(
    deploymentId: string,
    change: (restoreId: string) => RestoreChange,
    now: Date,
  ): Promise<void> {
    for (const { id, endedAt } of await this.store.ofDeployment(deploymentId))
      if (!endedAt) await this.store.change(id, change(id), now);
  }

  /**
   * A deployment that ended otherwise leaves the application on the data it had. What it had restored
   * stays too, detached, until somebody deletes it: nothing here deletes data.
   */
  private async onEvent({ type, target, payload, occurredAt: now }: DomainEvent): Promise<void> {
    if (type !== 'deployment.failed' && type !== 'deployment.cancelled') return;
    const left = (await this.store.ofDeployment(target.id)).filter(({ endedAt }) => !endedAt);
    if (!left.length) return;
    // Its new release serves already, on the restored data: that data is the application's now.
    if (payload['routing'] === 'new_release_serving') {
      await this.keep(target.id, left, now);
      return;
    }
    // Some may have been filled before another one failed: that is written down too.
    const prefix = `d:${target.id}:data:`;
    const steps = await this.pipeline.stepsUnder(prefix);
    await this.filled(
      target.id,
      left.filter(
        ({ state, volumeName }) =>
          state === 'restoring' && steps.get(`${prefix}${volumeName}`)?.state === 'succeeded',
      ),
      now,
    );
    const failure = deploymentFailed(type === 'deployment.cancelled');
    for (const { id, actionId } of left)
      await this.store.change(
        id,
        { state: 'failed', failure, soiled: actionId !== null, endedAt: now },
        now,
      );
    const [{ organizationId, projectId, environmentId, applicationId }] = left;
    if (applicationId)
      await this.applicationVolumes.abandon(
        { organizationId, projectId, environmentId, id: applicationId },
        left.flatMap(({ volumeId }) => volumeId ?? []),
        SYSTEM_ACTOR,
        now,
      );
  }

  /** What `succeeded` does once the deployment ends: the restored volumes take the names. */
  private async keep(deploymentId: string, left: readonly Restore[], now: Date): Promise<void> {
    const [{ organizationId, projectId, environmentId, applicationId }] = left;
    if (!applicationId) return;
    const deployment = await this.deployments.find(applicationId, deploymentId);
    const release =
      deployment && (await this.deployments.release(applicationId, deployment.releaseId));
    if (!release) throw new Error('a deployment that restored volumes lost its release');
    const owner = { organizationId, projectId, environmentId, id: applicationId };
    const previous = await this.applicationVolumes.takeOver(
      owner,
      await this.of(deploymentId),
      restoredSet(now, release.number),
      SYSTEM_ACTOR,
      now,
    );
    await this.succeeded(deploymentId, previous, now);
    // As once draining succeeded: nothing mounts the previous one any more, and the one that serves is
    // backed up as its configuration says.
    await this.applicationVolumes.detach(owner, release.config, SYSTEM_ACTOR, now);
    await this.schedules.reconcile(organizationId, applicationId, release.config, now);
  }

  private publish(
    { organizationId, projectId, environmentId, id: applicationId }: Application,
    release: Release,
    deployment: DeploymentRecord,
    actor: Actor,
    occurredAt: Date,
    payload: Readonly<Record<string, string | number>>,
  ): Promise<void> {
    const event = (type: string, target: string, id: string, extra: object) =>
      createEvent({
        type,
        organizationId,
        actor,
        target: { type: target, id },
        payload: { projectId, environmentId, applicationId, ...extra },
        occurredAt,
      });
    return this.events.publish([
      event('release.created', 'release', release.id, {
        number: release.number,
        image: release.image,
        configSha: release.configSha,
        copyOf: payload['restoreOf'],
      }),
      event('deployment.queued', 'deployment', deployment.id, {
        releaseId: release.id,
        trigger: deployment.trigger,
      }),
      event('application.restore_requested', 'application', applicationId, {
        ...payload,
        deploymentId: deployment.id,
      }),
    ]);
  }
}
