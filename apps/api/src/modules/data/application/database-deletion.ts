import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { createEvent, isTenantId, NotFoundError, type Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { AgentConfirmations } from '../../confirmations/application/agent-confirmations';
import { ConfirmationTargets } from '../../confirmations/application/confirmation-targets';
import { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import type {
  ConfirmationTarget,
  ConfirmationTargetResolver,
} from '../../confirmations/application/ports';
import type { ConfirmationRequest } from '../../confirmations/domain/confirmation-token';
import { DatabaseApplications } from '../../deployments/application/database-applications';
import { PIPELINE_STORE, type PipelineStore } from '../../deployments/application/ports';
import { observedStatus } from '../../fleet/domain/node';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import {
  resourceActor,
  type ResourceSecurityContext as SecurityContext,
} from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { ask, databaseBusy, type DatabaseTarget } from '../domain/database';
import { assertDeletable } from '../domain/database-deletion';

import { databaseDeleted } from './database-runs';
import {
  DATABASE_STORE,
  DATABASE_TRANSACTION,
  DATABASE_WAKER,
  type DatabaseStore,
  type DatabaseTransaction,
  type DatabaseWaker,
  restoringInPlace,
} from './ports';

/**
 * The deletion of a managed database with its data (ADR 0038, section 8), on a person's
 * confirmation of its name. In the transaction that spends it, the control plane signs the one its
 * server checks, for that volume alone. `DatabaseRuns` then asks for each step, and removes the
 * records once the server says that the data is gone. Backups outlive the database.
 */
@Injectable()
export class DatabaseDeletion implements ConfirmationTargetResolver, OnModuleInit {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_TRANSACTION) private readonly transaction: DatabaseTransaction,
    @Inject(DATABASE_WAKER) private readonly waker: DatabaseWaker,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    private readonly applications: DatabaseApplications,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    private readonly confirmations: ConfirmationVerifier,
    private readonly agentConfirmations: AgentConfirmations,
    private readonly targets: ConfirmationTargets,
    private readonly events: DomainEventBus,
  ) {}

  onModuleInit(): void {
    this.targets.register('database.delete', this);
    // The same name is typed for a restore in its place (DatabaseRestores).
    this.targets.register('database.restore', this);
  }

  /** Called inside the requester's tenant transaction: the name to type is the database's. */
  async resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null> {
    if (!isTenantId(request.target)) return null;
    const database = (await this.store.byId(request.target))?.database;
    return database?.organizationId === request.organizationId
      ? {
          name: database.name,
          environment: { projectId: database.projectId, environmentId: database.environmentId },
        }
      : null;
  }

  /**
   * True when its server deletes the data: the database is `deleting` until the data is gone. False when
   * its server was removed from Shipkeep: the records went, and the data stays on that disk.
   */
  delete(
    context: SecurityContext,
    target: DatabaseTarget,
    id: string,
    confirmation: Secret,
    clock = () => new Date(),
  ): Promise<boolean> {
    const { organizationId } = target;
    const permission = 'database.delete';
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, target);
        return this.transaction.runTenant(organizationId, async () => {
          // No application is placed beside it meanwhile: placement reads its state after this.
          await this.pipeline.lockPlacement(organizationId);
          // Nor does a backup of it start.
          await this.store.lock(id);
          const stored = await this.store.find(target, id);
          if (!stored) throw new NotFoundError('database');
          const { database, place } = stored;
          if (restoringInPlace(stored)) throw databaseBusy(database.state);
          const state = ask(database.state, 'delete');
          const now = clock();
          const node = (await this.pipeline.nodes(organizationId)).find(
            (candidate) => candidate.id === place.nodeId,
          );
          assertDeletable({
            applications: await this.applications.using(database),
            copying: await this.store.copying(id),
            server: place.nodeRemoved
              ? undefined
              : {
                  name: place.nodeName,
                  ready:
                    node !== undefined &&
                    observedStatus(node as Parameters<typeof observedStatus>[0], now) === 'ready',
                },
          });
          const confirmationId = await this.confirmations.consume(
            confirmation,
            { organizationId, action: permission, target: id },
            context.userId,
            now,
          );
          const next = { state, failure: null, operation: database.operation + 1 };
          if (!(await this.store.move(database, next, now))) ask(state, 'delete');
          const actor = resourceActor(context);
          await this.events.publish([
            createEvent({
              type: 'database.delete_requested',
              organizationId,
              actor,
              target: { type: 'database', id },
              payload: {
                projectId: database.projectId,
                environmentId: database.environmentId,
                databaseId: id,
                name: database.name,
                nodeId: place.nodeId,
                confirmationId,
              },
              occurredAt: now,
            }),
          ]);
          if (place.nodeRemoved) {
            await this.store.delete(id, now);
            await this.events.publish([databaseDeleted(stored, actor, false, now)]);
            return false;
          }
          // Signed here, for the person who just confirmed, and kept until its step (DatabaseRuns).
          const { token } = await this.agentConfirmations.volumeRemoval(
            organizationId,
            place.volume,
            context.userId,
            now,
          );
          await this.store.keepConfirmation(database, token);
          await this.waker.wake(organizationId, id);
          return true;
        });
      },
      { permission, target },
    );
  }
}
