import { Inject, Injectable } from '@nestjs/common';
import { type Actor, createEvent, NotFoundError } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  type Limit,
  type OrganizationQuota,
  overrideValue,
  QuotaExceededError,
  type QuotaRefusal,
  reached,
} from '../domain/quota';

import { QUOTA_STORE, QUOTA_TRANSACTION, type QuotaStore, type QuotaTransaction } from './ports';
import { QuotaLimits } from './quota-limits';

const HOUR_MS = 3_600_000;

/**
 * The quotas of an organization where new work is admitted (ADR 0037, section 6). Each check runs
 * in the transaction that adds the work, under the organization's `runTenant`, and refuses it with
 * `409 quota_exceeded`; the refusal rolls that transaction back. At a limit, new work is refused
 * and nothing that runs is touched: no server is revoked, no rollback refused, nothing removed. A
 * limit lowered below the usage removes nothing either; new work waits until the usage is under it.
 */
@Injectable()
export class OrganizationQuotas {
  constructor(
    private readonly limits: QuotaLimits,
    @Inject(QUOTA_STORE) private readonly store: QuotaStore,
    @Inject(QUOTA_TRANSACTION) private readonly transaction: QuotaTransaction,
    private readonly events: DomainEventBus,
  ) {}

  /**
   * A new server: a join token issued (`serialize` false: a token is not a server), or a node
   * enrolled (`serialize` true: two enrollments of one organization pass this one at a time, so
   * they cannot both take its last place).
   */
  async assertServer(organizationId: string, serialize: boolean): Promise<void> {
    const limit = (await this.limits.current(organizationId)).servers;
    if (limit === null) return;
    if (serialize) await this.store.lock(organizationId, 'servers');
    const used = await this.store.serversInUse(organizationId);
    if (reached(used, limit))
      throw new QuotaExceededError('servers', limit, used, { organizationId });
  }

  /**
   * A new deployment that releases a configuration, by a person or a push; never a rollback, a
   * stop or a maintenance change, which no quota refuses. One that builds is refused too while the
   * organization's images fill its registry quota (measured after each push: one build can go over
   * by its own image). Deployments of one organization pass this one at a time.
   */
  async assertDeployment(organizationId: string, builds: boolean, now: Date): Promise<void> {
    const limits = await this.limits.current(organizationId);
    if (builds && limits.registry !== null) {
      const used = (await this.store.usage(organizationId))?.registryBytes ?? 0;
      if (reached(used, limits.registry))
        throw new QuotaExceededError('registry', limits.registry, used, { organizationId });
    }
    if (limits.deployments === null) return;
    await this.store.lock(organizationId, 'deployments');
    const refusal = await this.deploymentRefusal(organizationId, 0, now);
    if (refusal) throw refusal;
  }

  /**
   * Why a deployment that builds nothing would be refused now, once `others` more were admitted;
   * undefined when it would not. It admits nothing, so it passes beside those that are admitted.
   */
  async deploymentRefusal(
    organizationId: string,
    others: number,
    now: Date,
  ): Promise<QuotaExceededError | undefined> {
    const limit = (await this.limits.current(organizationId)).deployments;
    if (limit === null) return undefined;
    const since = new Date(now.getTime() - HOUR_MS);
    const used = (await this.store.deploymentsSince(organizationId, since)) + others;
    if (!reached(used, limit)) return undefined;
    return new QuotaExceededError('deployments', limit, used, { organizationId });
  }

  /**
   * Whether a build of the organization may push now (ADR 0037): refused, as a refusal to audit,
   * once its images as last measured fill its registry quota. Asked by the registry's token
   * endpoint when a grant asks to push, so a build admitted below the quota pushes nothing more
   * once another one's push filled it. Runs in a transaction of its own.
   */
  pushRefusal(organizationId: string): Promise<QuotaRefusal | undefined> {
    return this.transaction.runTenant(organizationId, async () => {
      const limit = (await this.limits.current(organizationId)).registry;
      if (limit === null) return undefined;
      const used = (await this.store.usage(organizationId))?.registryBytes ?? 0;
      return reached(used, limit)
        ? { quota: 'registry', limit, used, subject: { organizationId } }
        : undefined;
    });
  }

  /**
   * Sets the organization's own limit of one quota, or gives it the installation's again with
   * `default` (ADR 0037, section 5: `node main.js organization quota --id <id> --<quota>
   * <value|default>`). Audited as `organization.quota_changed` with the actor given, the operator's;
   * a failed audit changes nothing. No route reaches it.
   */
  async setOverride(
    organizationId: string,
    quota: OrganizationQuota,
    value: unknown,
    actor: Actor,
    now = new Date(),
  ): Promise<{ override: number | null; previous: number | null; limit: Limit }> {
    const override = overrideValue(quota, value);
    const result = await this.transaction.runTenant(organizationId, async () => {
      if (!(await this.store.exists(organizationId))) throw new NotFoundError('organization');
      const previous = await this.store.setOverride(organizationId, quota, override, now);
      await this.events.publish([
        createEvent({
          type: 'organization.quota_changed',
          occurredAt: now,
          organizationId,
          actor,
          target: { type: 'organization', id: organizationId },
          payload: { quota, override, previous },
        }),
      ]);
      const limit = (await this.limits.current(organizationId, now.getTime()))[quota];
      return { override, previous, limit };
    });
    this.limits.forget(organizationId);
    return result;
  }
}
