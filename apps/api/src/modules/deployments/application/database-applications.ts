import { Inject, Injectable } from '@nestjs/common';
import { createEvent, isDomainError, SYSTEM_ACTOR } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { OrganizationQuotas } from '../../quotas/application/organization-quotas';
import type { RedeployRefusal } from '../domain/databases';
import { applicationInMaintenance, inMaintenance } from '../domain/maintenance';
import {
  applicationNotRunning,
  deploymentInProgress,
  type Release,
  type ReleaseDraft,
  rollbackDraft,
} from '../domain/release';

import {
  type ApplicationOfDatabase,
  DEPLOYMENT_STORE,
  DEPLOYMENT_WAKER,
  type DeploymentStore,
  type DeploymentWaker,
} from './ports';

/** By the code of the refusal. */
const REASONS: Partial<Record<string, RedeployRefusal['reason']>> = {
  application_in_maintenance: 'maintenance',
  quota_exceeded: 'quota',
};

interface DatabaseName {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly name: string;
}

/**
 * The applications that use a managed database (ADR 0038): those with a container that has its
 * connection string, or about to have one. Every method runs inside the caller's tenant
 * transaction.
 */
@Injectable()
export class DatabaseApplications {
  constructor(
    @Inject(DEPLOYMENT_STORE) private readonly store: DeploymentStore,
    @Inject(DEPLOYMENT_WAKER) private readonly waker: DeploymentWaker,
    private readonly quotas: OrganizationQuotas,
    private readonly events: DomainEventBus,
  ) {}

  using(database: DatabaseName): Promise<ApplicationOfDatabase[]> {
    return this.store.usingDatabase(database.environmentId, database.name);
  }

  /**
   * Deploys what an application serves again, as the system: a copy of its release, whose
   * containers get the password in use when they are made. Answers why when it cannot be.
   */
  async deployAgain(
    database: DatabaseName,
    applicationId: string,
    now: Date,
  ): Promise<RedeployRefusal | undefined> {
    let source: Release | undefined;
    let draft: ReleaseDraft;
    try {
      const running = await this.store.active(applicationId);
      if (running) throw deploymentInProgress(running.state);
      const serving = await this.store.serving(applicationId);
      if (inMaintenance(serving)) throw applicationInMaintenance();
      source = serving && (await this.store.release(applicationId, serving.releaseId));
      if (!source) throw applicationNotRunning();
      draft = rollbackDraft(source);
      await this.quotas.assertDeployment(database.organizationId, false, now);
    } catch (error: unknown) {
      if (!isDomainError(error)) throw error;
      return { reason: REASONS[error.code] ?? 'other', message: error.message };
    }
    // From here on something is written: one queued at the same moment undoes the whole round,
    // which its worker runs again.
    const release = await this.store.copyRelease(source, null, now);
    const deployment = release && (await this.store.queue(release, draft, 'rotation', null, now));
    if (!deployment) throw deploymentInProgress();
    const event = (type: string, target: string, id: string, payload: object) =>
      createEvent({
        type,
        organizationId: database.organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: target, id },
        payload: {
          projectId: database.projectId,
          environmentId: database.environmentId,
          applicationId,
          ...payload,
        },
        occurredAt: now,
      });
    await this.events.publish([
      event('release.created', 'release', release.id, {
        number: release.number,
        image: release.image,
        configSha: release.configSha,
        copyOf: source.number,
      }),
      event('deployment.queued', 'deployment', deployment.id, {
        releaseId: release.id,
        trigger: deployment.trigger,
        database: database.name,
      }),
    ]);
    await this.waker.wake(database.organizationId, deployment.id);
    return undefined;
  }
}
