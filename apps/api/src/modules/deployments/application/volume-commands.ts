import { create } from '@bufbuild/protobuf';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import {
  createEvent,
  type DomainEvent,
  isTenantId,
  NotFoundError,
  type Secret,
} from '@shipkeep/domain';
import { RemoveVolumeSchema } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { AgentConfirmations } from '../../confirmations/application/agent-confirmations';
import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';
import { observedStatus } from '../../fleet/domain/node';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { refuseRemoval } from '../domain/volume-removal';
import type { OwnedVolume } from '../domain/volumes';

import { ApplicationVolumes } from './application-volumes';
import {
  ACTION_QUEUE,
  type ActionQueue,
  DEPLOYMENT_TRANSACTION,
  type DeploymentTransaction,
  VOLUME_COPIES,
  VOLUME_STORE,
  type VolumeCopies,
  type VolumeStore,
} from './ports';

interface EnvironmentTarget {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

/**
 * The volumes of an environment, detached ones included, and the removal of one with its data
 * (ADR 0038, section 8). A removal needs the person's confirmation of that volume, by its name.
 * Its server then gets one of its own for the volume in Docker, checks it and removes the data;
 * the record goes once it said so, and stays with the reason when it could not.
 */
@Injectable()
export class VolumeCommands implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(VOLUME_STORE) private readonly store: VolumeStore,
    @Inject(VOLUME_COPIES) private readonly copies: VolumeCopies,
    @Inject(ACTION_QUEUE) private readonly queue: ActionQueue,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    private readonly volumes: ApplicationVolumes,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly confirmations: ConfirmationVerifier,
    private readonly agentConfirmations: AgentConfirmations,
    private readonly targets: ConfirmationTargets,
    private readonly events: DomainEventBus,
  ) {}

  onModuleInit(): void {
    this.targets.register('volume.remove', this);
    this.events.subscribe((event) => this.onEvent(event));
  }

  /** Called inside the requester's tenant transaction: the name to type is the volume's. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    if (!isTenantId(request.target)) return null;
    const volume = await this.store.find(request.organizationId, request.target);
    return volume
      ? {
          name: volume.name,
          environment: { projectId: volume.project.id, environmentId: volume.environment.id },
        }
      : null;
  }

  /** At most 200, the fullest first. */
  list(
    context: SecurityContext,
    target: EnvironmentTarget,
  ): Promise<{ items: OwnedVolume[]; truncated: boolean }> {
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'environment.read', target);
        return this.transaction.runTenant(target.organizationId, () =>
          this.volumes.ofOrganization(target.organizationId, {
            environmentId: target.environmentId,
          }),
        );
      },
      { permission: 'environment.read', target },
    );
  }

  /**
   * Asks the volume's server to remove it with its data, on a confirmation spent in the same
   * transaction. Answers the action that does it, or null when the server was removed from
   * Shipkeep: nothing can be asked of it, so only the record goes and the data stays there.
   */
  remove(
    context: SecurityContext,
    target: EnvironmentTarget,
    volumeId: string,
    confirmation: Secret,
    now = new Date(),
  ): Promise<{ actionId: string | null }> {
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'volume.delete', target);
        return this.transaction.runTenant(target.organizationId, async () => {
          const found = await this.store.lock(target, volumeId);
          if (!found) throw new NotFoundError('resource');
          const { volume, server, restoring } = found;
          const { organizationId } = target;
          refuseRemoval(
            volume,
            {
              ready: observedStatus(server, now) === 'ready',
              restoring,
              copying: await this.copies.copying(
                organizationId,
                volume.nodeId,
                volume.dockerName,
                now,
              ),
            },
            now,
          );
          const confirmationId = await this.confirmations.consume(
            confirmation,
            { organizationId, action: 'volume.remove', target: volume.id },
            context.userId,
            now,
          );
          const actor = resourceActor(context);
          if (volume.serverRemoved) {
            if (!(await this.store.delete(volume.id))) throw new NotFoundError('resource');
            await this.publish('volume.removed', organizationId, volume, actor, now, {
              confirmationId,
              dataRemoved: false,
            });
            return { actionId: null };
          }
          const { token, expiresAt } = await this.agentConfirmations.volumeRemoval(
            organizationId,
            volume.dockerName,
            context.userId,
            now,
          );
          const queued = await this.queue.enqueue({
            organizationId,
            nodeId: volume.nodeId,
            idempotencyKey: `v:${confirmationId}:remove`,
            action: {
              case: 'removeVolume',
              value: create(RemoveVolumeSchema, {
                name: volume.dockerName,
                confirmationToken: token.expose(),
              }),
            },
            // Past it, the server would refuse the confirmation anyway.
            deadline: expiresAt,
            actor,
          });
          await this.store.askRemoval(volume.id, queued.id, now);
          await this.publish('volume.removal_requested', organizationId, volume, actor, now, {
            confirmationId,
            actionId: queued.id,
          });
          return { actionId: queued.id };
        });
      },
      { permission: 'volume.delete', target },
    );
  }

  /** The data is gone: so is the record, in the transaction that keeps its server's answer. */
  private async onEvent(event: DomainEvent): Promise<void> {
    if (event.type !== 'fleet.action.succeeded' || event.payload['kind'] !== 'removeVolume') return;
    const { organizationId, actor, occurredAt, target } = event;
    if (!organizationId) return;
    const volume = await this.store.removedBy(organizationId, target.id);
    if (!volume || !(await this.store.delete(volume.id))) return;
    await this.publish('volume.removed', organizationId, volume, actor, occurredAt, {
      actionId: target.id,
      dataRemoved: true,
    });
  }

  private publish(
    type: 'volume.removal_requested' | 'volume.removed',
    organizationId: string,
    volume: OwnedVolume,
    actor: DomainEvent['actor'],
    occurredAt: Date,
    extra: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    return this.events.publish([
      createEvent({
        type,
        organizationId,
        actor,
        target: { type: 'volume', id: volume.id },
        payload: {
          projectId: volume.project.id,
          environmentId: volume.environment.id,
          applicationId: volume.application?.id ?? null,
          databaseId: volume.database?.id ?? null,
          name: volume.name,
          nodeId: volume.nodeId,
          ...extra,
        },
        occurredAt,
      }),
    ]);
  }
}
