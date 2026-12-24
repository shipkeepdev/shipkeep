import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';

import { ValueDecryptionError } from '../../../platform/crypto/envelope';
import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { GithubWebhookStore } from '../application/ports';
import {
  changeApplies,
  DELIVERY_RETENTION_MS,
  type DeliveryHeaders,
  type InstallationChange,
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

  async speaksFor(organizationId: string, appId: number, installationId: number): Promise<boolean> {
    const row = await this.database.client.githubInstallation.findUnique({
      where: {
        organizationId_installationId: { organizationId, installationId: BigInt(installationId) },
      },
      select: { appId: true },
    });
    return !row || row.appId === BigInt(appId);
  }

  async lockInstallation(
    organizationId: string,
    installationId: number,
  ): Promise<RecordedInstallation | undefined> {
    // One installation's deliveries apply one at a time, its first one included: two at once
    // would both find the same row, and the older could write last. The lock lasts as long as
    // the delivery's transaction, so there must be one.
    if (!this.database.inTransaction())
      throw new Error('An installation change applies inside its delivery transaction.');
    await this.database.client
      .$queryRaw`SELECT pg_advisory_xact_lock(${installationLockKey(organizationId, installationId)})::text`;
    const row = await this.database.client.githubInstallation.findUnique({
      where: {
        organizationId_installationId: { organizationId, installationId: BigInt(installationId) },
      },
      select: { updatedAt: true, suspendedAt: true, deletedAt: true },
    });
    return row ?? undefined;
  }

  async applyInstallation(
    organizationId: string,
    appId: number,
    change: InstallationChange,
    now: Date,
  ): Promise<boolean> {
    const existing = await this.lockInstallation(organizationId, change.installationId);
    const client = this.database.client.githubInstallation;
    const where = {
      organizationId_installationId: {
        organizationId,
        installationId: BigInt(change.installationId),
      },
    };
    if (!changeApplies(change, existing)) return false;
    // An App's own secret signs what its owner on GitHub likes: it changes nothing of another App.
    if (!(await this.speaksFor(organizationId, appId, change.installationId))) return false;
    if (change.action === 'deleted') {
      // The tombstone outlives the delivery records: nothing brings the installation back.
      if (existing)
        await client.update({
          where,
          data: {
            deletedAt: now,
            updatedAt: new Date(Math.max(existing.updatedAt.getTime(), change.updatedAt.getTime())),
          },
        });
      else
        await client.create({
          data: {
            organizationId,
            installationId: BigInt(change.installationId),
            appId: BigInt(appId),
            accountLogin: change.accountLogin,
            accountType: change.accountType,
            repositorySelection: change.repositorySelection,
            suspendedAt: null,
            createdAt: now,
            updatedAt: change.updatedAt,
            deletedAt: now,
          },
        });
      return true;
    }
    const suspendedAt =
      change.action === 'suspend'
        ? change.updatedAt
        : change.action === 'repositories'
          ? (existing?.suspendedAt ?? null)
          : null;
    const facts = {
      accountLogin: change.accountLogin,
      accountType: change.accountType,
      repositorySelection: change.repositorySelection,
      suspendedAt,
      updatedAt: change.updatedAt,
    };
    // A change for an installation not recorded yet, its `created` delivery lost, records it.
    if (!existing)
      await client.create({
        data: {
          organizationId,
          installationId: BigInt(change.installationId),
          appId: BigInt(appId),
          ...facts,
          createdAt: now,
        },
      });
    else await client.update({ where, data: facts });
    return true;
  }
}

/** The lock that applies one installation's deliveries one at a time. */
export function installationLockKey(organizationId: string, installationId: number): bigint {
  const hash = createHash('sha256')
    .update(`shipkeep:github-installation:${organizationId}:${String(installationId)}`)
    .digest('hex');
  return BigInt.asIntN(64, BigInt(`0x${hash.slice(0, 16)}`));
}
