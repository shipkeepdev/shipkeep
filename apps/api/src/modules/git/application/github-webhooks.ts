import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import {
  createEvent,
  InvalidInputError,
  isTenantId,
  type Secret,
  SYSTEM_ACTOR,
} from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';
import {
  deliveryHeaders,
  installationChange,
  MAX_WEBHOOK_BYTES,
  pingedApp,
  pushOf,
  WebhookRejected,
} from '../domain/github-webhook';

import {
  GIT_TRANSACTION,
  GITHUB_PUSHES,
  GITHUB_WEBHOOK_STORE,
  type GitTransaction,
  type GithubPushes,
  type GithubWebhookStore,
} from './ports';

/** What a delivery did; GitHub gets the same answer for each. */
export type DeliveryOutcome = 'applied' | 'duplicate' | 'ignored';

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
/** The audit event of each installation change, learned from an event or read from GitHub. */
export const INSTALLATION_AUDITED = {
  created: 'github.installation_added',
  deleted: 'github.installation_removed',
  suspend: 'github.installation_suspended',
  unsuspend: 'github.installation_unsuspended',
  repositories: 'github.installation_repositories_changed',
} as const;

/**
 * Deliveries of an organization's GitHub Apps (ADR 0031). The signature is checked over the raw
 * body, in constant time, before anything is parsed. The App whose secret signed it is the one that
 * speaks, for its own installations only (ADR 0042). A delivery is recorded in the transaction
 * that applies it, so a delivery that failed is not recorded and GitHub's redelivery is processed;
 * one recorded before does nothing.
 */
@Injectable()
export class GithubWebhooks {
  constructor(
    @Inject(GITHUB_WEBHOOK_STORE) private readonly store: GithubWebhookStore,
    @Inject(GIT_TRANSACTION) private readonly transaction: GitTransaction,
    @Inject(GITHUB_PUSHES) private readonly pushes: GithubPushes,
    private readonly events: DomainEventBus,
    private readonly legal: LegalAcceptances,
    private readonly suspensions: OrganizationSuspensions,
  ) {}

  async receive(
    organizationId: string,
    headers: { event?: string; delivery?: string; signature?: string },
    body: Buffer,
    now = new Date(),
  ): Promise<DeliveryOutcome> {
    // `byteLength`, not `length`: the body is bytes, never a string or an array.
    if (!isTenantId(organizationId) || body.byteLength > MAX_WEBHOOK_BYTES)
      throw new WebhookRejected();
    const delivery = deliveryHeaders(headers);
    const secrets = await this.transaction.runTenant(organizationId, () =>
      this.store.webhookSecrets(organizationId),
    );
    const given = Buffer.from(delivery.signature, 'hex');
    // GitHub names the App in a header it does not sign, so each secret is tried: they are few.
    const app = secrets.find(({ secret }) => signs(secret, body, given));
    // An organization without an App answers as a wrong signature does.
    if (!app) throw new WebhookRejected();
    let payload: unknown;
    try {
      payload = JSON.parse(body.toString('utf8'));
    } catch {
      throw new InvalidInputError('github_webhook_invalid', 'This delivery is not JSON.');
    }
    // GitHub signs the body, not the delivery identifier: the same body under a new identifier is
    // the same delivery.
    const bodySha256 = new Uint8Array(createHash('sha256').update(body).digest());
    return this.transaction.runTenant(organizationId, async () => {
      // The App whose secret signed this may have been replaced or removed since it was read (#844):
      // its deliveries are then refused, as they are from now on.
      if (!(await this.store.holdApp(organizationId, app.appId))) throw new WebhookRejected();
      // A suspended organization's deliveries are ignored, and not recorded (ADR 0037, section
      // 7): GitHub's redelivery once the suspension ends is applied. The answer is the same.
      if (await this.suspensions.isSuspended(organizationId)) return 'ignored';
      if (!(await this.store.recordDelivery(organizationId, delivery, bodySha256, now)))
        return 'duplicate';
      switch (delivery.event) {
        case 'ping':
          if (pingedApp(payload) !== app.appId) throw new WebhookRejected();
          return 'applied';
        case 'installation':
        case 'installation_repositories':
          return this.installation(organizationId, delivery.event, payload, app.appId, now);
        case 'push': {
          // Queued with its record: the deployments context checks the branch head and deploys.
          const push = pushOf(organizationId, payload);
          if (!push) return 'ignored';
          if (!(await this.store.speaksFor(organizationId, app.appId, push.installationId)))
            return 'ignored';
          // A deployment is new work: an organization whose DPA waits for an owner does none
          // (ADR 0037, section 9). The push is recorded, so a redelivery changes nothing.
          if (!(await this.legal.organizationAccepted(organizationId))) return 'ignored';
          await this.pushes.enqueue(push);
          return 'applied';
        }
        default:
          return 'ignored';
      }
    });
  }

  private async installation(
    organizationId: string,
    event: 'installation' | 'installation_repositories',
    payload: unknown,
    appId: number,
    now: Date,
  ): Promise<DeliveryOutcome> {
    const change = installationChange(event, payload, appId, now);
    if (!change) return 'ignored';
    if (!(await this.store.applyInstallation(organizationId, appId, change, now))) return 'ignored';
    const sender = (payload as { sender?: { login?: unknown } }).sender?.login;
    await this.events.publish([
      createEvent({
        type: INSTALLATION_AUDITED[change.action],
        organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'github_installation', id: String(change.installationId) },
        payload: {
          installationId: change.installationId,
          accountLogin: change.accountLogin,
          accountType: change.accountType,
          repositorySelection: change.repositorySelection,
          githubSender: typeof sender === 'string' && LOGIN.test(sender) ? sender : null,
        },
        occurredAt: now,
      }),
    ]);
    return 'applied';
  }
}

/** Whether a secret signed the body, compared in constant time. */
function signs(secret: Secret, body: Buffer, given: Buffer): boolean {
  const expected = createHmac('sha256', secret.expose()).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
}
