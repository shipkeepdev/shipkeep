import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';

import { ValueDecryptionError } from '../../../platform/crypto/envelope';
import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { GithubWebhookStore } from '../application/ports';
import {
  changeApplies,
  changeSince,
  DELIVERY_RETENTION_MS,
  type DeliveryHeaders,
  type InstallationChange,
  type InstallationRead,
  type RecordedInstallation,
} from '../domain/github-webhook';

import { githubAppLockKey } from './github-app-lock';

@Injectable()
export class PrismaGithubWebhookStore implements GithubWebhookStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async webhookSecrets(organizationId: string): Promise<{ appId: number; secret: Secret }[]> {
    // An organization being deleted takes no webhook (ADR 0037, section 8).
    const rows = await this.database.client.githubApp.findMany({
      where: { organizationId, organization: { purgeAt: null } },
      orderBy: { createdAt: 'asc' },
      select: { appId: true, webhookSecretEnc: true },
    });
    const secrets: { appId: number; secret: Secret }[] = [];
    for (const row of rows)
      try {
        const secret = await this.envelope.decryptFor(
          `organization:${organizationId}`,
          `github-app:${String(row.appId)}:webhook-secret`,
          Buffer.from(row.webhookSecretEnc),
        );
        secrets.push({ appId: Number(row.appId), secret: new Secret(secret.toString('utf8')) });
      } catch (error: unknown) {
        // A secret that no longer decrypts (a row moved or altered) authenticates nothing, and does
        // not silence the other Apps. A data key that cannot be read reaches the caller as it is,
        // and GitHub delivers again later.
        if (!(error instanceof ValueDecryptionError)) throw error;
      }
    return secrets;
  }

  async recordDelivery(
    organizationId: string,
    delivery: DeliveryHeaders,
    bodySha256: Uint8Array,
    now: Date,
  ): Promise<boolean> {
    // Expired records go unless another delivery is removing them: a purge never waits for
    // another delivery's transaction, which may itself wait for its installation.
    const expired = new Date(now.getTime() - DELIVERY_RETENTION_MS);
    await this.database.client.$executeRaw`
      DELETE FROM github_deliveries
      WHERE (organization_id, delivery_id) IN (
        SELECT organization_id, delivery_id FROM github_deliveries
        WHERE organization_id = ${organizationId}::uuid AND received_at < ${expired}
        FOR UPDATE SKIP LOCKED
      )`;
    // Either key already recorded, the identifier or the body, skips the row.
    const recorded = await this.database.client.githubDelivery.createMany({
      data: {
        organizationId,
        deliveryId: delivery.delivery,
        bodySha256: new Uint8Array(bodySha256),
        event: delivery.event,
        receivedAt: now,
      },
      skipDuplicates: true,
    });
    return recorded.count === 1;
  }

  async holdApp(organizationId: string, appId: number): Promise<boolean> {
    // Shared: deliveries do not wait for each other, only for an App being replaced or removed.
    await this.database.client
      .$queryRaw`SELECT pg_advisory_xact_lock_shared(${githubAppLockKey(organizationId)})::text`;
    const row = await this.database.client.githubApp.findUnique({
      where: { organizationId_appId: { organizationId, appId: BigInt(appId) } },
      select: { appId: true },
    });
    return row !== null;
  }

  async appOf(organizationId: string, installationId: number): Promise<number | null | undefined> {
    const row = await this.database.client.githubInstallation.findUnique({
      where: {
        organizationId_installationId: { organizationId, installationId: BigInt(installationId) },
      },
      select: { appId: true },
    });
    return row ? appNumber(row.appId) : undefined;
  }

  async applyInstallation(
    organizationId: string,
    appId: number,
    change: InstallationChange,
    now: Date,
  ): Promise<boolean> {
    const existing = await this.locked(organizationId, change.installationId);
    // An App's signature says nothing of an installation recorded for another one.
    if (existing && existing.appId !== appId) return false;
    if (!changeApplies(change, existing)) return false;
    await this.write(organizationId, appId, change, existing, now);
    return true;
  }

  async applyRead(
    organizationId: string,
    appId: number,
    read: InstallationRead,
    now: Date,
  ): Promise<InstallationChange | undefined> {
    const existing = await this.locked(organizationId, read.installationId);
    // Recorded for another App, a tombstone included: that App was wrong, so nothing of it is kept.
    const own = existing?.appId === appId ? existing : undefined;
    const change = changeSince(read, own);
    if (!changeApplies(change, own)) return undefined;
    await this.write(organizationId, appId, change, own, now);
    return change;
  }

  /**
   * What is recorded of an installation, whose changes then wait until the transaction ends. One
   * installation's deliveries apply one at a time, its first one included: two at once would both
   * find the same row, and the older could write last.
   */
  private async locked(
    organizationId: string,
    installationId: number,
  ): Promise<(RecordedInstallation & { readonly appId: number | null }) | undefined> {
    // The lock lasts as long as the delivery's transaction, so there must be one.
    if (!this.database.inTransaction())
      throw new Error('An installation change applies inside its delivery transaction.');
    await this.database.client
      .$queryRaw`SELECT pg_advisory_xact_lock(${installationLockKey(organizationId, installationId)})::text`;
    const row = await this.database.client.githubInstallation.findUnique({
      where: {
        organizationId_installationId: { organizationId, installationId: BigInt(installationId) },
      },
      select: { appId: true, updatedAt: true, suspendedAt: true, deletedAt: true },
    });
    return row ? { ...row, appId: appNumber(row.appId) } : undefined;
  }

  /** Writes a change that applies to `own`, what is recorded of the installation as that App's. */
  private async write(
    organizationId: string,
    appId: number,
    change: InstallationChange,
    own: RecordedInstallation | undefined,
    now: Date,
  ): Promise<void> {
    const client = this.database.client.githubInstallation;
    const installationId = BigInt(change.installationId);
    const where = { organizationId_installationId: { organizationId, installationId } };
    const removed = change.action === 'deleted';
    // The tombstone outlives the delivery records: nothing brings the installation back.
    if (removed && own) {
      await client.update({
        where,
        data: {
          deletedAt: now,
          updatedAt: new Date(Math.max(own.updatedAt.getTime(), change.updatedAt.getTime())),
        },
      });
      return;
    }
    const facts = {
      appId: BigInt(appId),
      accountLogin: change.accountLogin,
      accountType: change.accountType,
      repositorySelection: change.repositorySelection,
      suspendedAt:
        change.action === 'suspend'
          ? change.updatedAt
          : change.action === 'repositories'
            ? (own?.suspendedAt ?? null)
            : null,
      updatedAt: change.updatedAt,
      deletedAt: removed ? now : null,
    };
    // A change for an installation not recorded yet, its `created` delivery lost, records it.
    await client.upsert({
      where,
      create: { organizationId, installationId, ...facts, createdAt: now },
      update: facts,
    });
  }
}

/** GitHub's identifiers fit a number: each was one when it was checked and stored. */
function appNumber(appId: bigint | null): number | null {
  return appId === null ? null : Number(appId);
}

/** The lock that applies one installation's deliveries one at a time. */
export function installationLockKey(organizationId: string, installationId: number): bigint {
  const hash = createHash('sha256')
    .update(`shipkeep:github-installation:${organizationId}:${String(installationId)}`)
    .digest('hex');
  return BigInt.asIntN(64, BigInt(`0x${hash.slice(0, 16)}`));
}
