import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { type Actor, createEvent, type DomainEvent, stop } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { APPLICATION_STORE, type ApplicationStore } from '../../apps/application/ports';
import { domainsReleased } from '../../apps/domain/domain-events';
import { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';

import {
  DEPLOYMENT_STORE,
  DEPLOYMENT_WAKER,
  type DeploymentStore,
  type DeploymentWaker,
  PIPELINE_STORE,
  type PipelineStore,
} from './ports';

const CANCELLED_BY_SUSPENSION = 'Cancelled: the organization is suspended.';

/**
 * The deployments of a suspended organization (ADR 0037, section 7). Its queued deployments are
 * cancelled in the transaction of its suspension, by the same actor; a deployment under way
 * finishes. A deployment queued while it is suspended fails the command that queued it: the
 * organization's row is shared-locked for the check, so a suspension either sees that deployment
 * and cancels it, or comes first and refuses it.
 */
@Injectable()
export class SuspendedDeployments implements OnModuleInit {
  constructor(
    private readonly events: DomainEventBus,
    @Inject(DEPLOYMENT_STORE) private readonly deployments: DeploymentStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: PipelineStore,
    @Inject(APPLICATION_STORE) private readonly applications: ApplicationStore,
    @Inject(DEPLOYMENT_WAKER) private readonly waker: DeploymentWaker,
    private readonly suspensions: OrganizationSuspensions,
  ) {}

  onModuleInit(): void {
    this.events.subscribe((event) => this.onEvent(event));
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    const organizationId = event.organizationId;
    if (!organizationId) return;
    if (event.type === 'organization.suspended')
      await this.cancelQueued(organizationId, event.actor, event.occurredAt);
    else if (event.type === 'deployment.queued')
      await this.suspensions.assertNotSuspended(organizationId, true);
  }

  /** Cancels the organization's queued deployments; runs in the caller's tenant transaction. */
  private async cancelQueued(organizationId: string, actor: Actor, now: Date): Promise<void> {
    for (const current of await this.deployments.queuedIn(organizationId)) {
      const application = await this.pipeline.application(current.applicationId);
      if (!application) continue;
      const stopped = stop(current, 'cancelled', CANCELLED_BY_SUSPENSION, now);
      if (
        !(await this.deployments.transition({ ...current, ...stopped.deployment }, 'queued', now))
      )
        continue;
      await this.events.publish([
        createEvent({
          type: 'deployment.cancelled',
          organizationId,
          actor,
          target: { type: 'deployment', id: current.id },
          payload: {
            projectId: application.projectId,
            environmentId: application.environmentId,
            applicationId: application.id,
            releaseId: current.releaseId,
            from: current.state,
            routing: stopped.routing,
          },
          occurredAt: now,
        }),
      ]);
      // As for a cancellation through the API: what nothing placed serves is free (#302).
      const released = await this.applications.releaseUnservedDomains(application);
      if (released.length)
        await this.events.publish(domainsReleased(application, released, actor, now));
      await this.waker.wake(organizationId, current.id);
    }
  }
}
