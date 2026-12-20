import { Injectable } from '@nestjs/common';
import { ConflictError, NotFoundError, Secret } from '@shipkeep/domain';

import { ValueDecryptionError } from '../../../platform/crypto/envelope';
import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { Prisma } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { GithubAppFlow, GithubAppStore, StoredGithubApp } from '../application/ports';
import type { CreatedGithubApp, GithubAppMetadata } from '../domain/github-app';

import { githubAppLockKey } from './github-app-lock';

const METADATA = {
  appId: true,
  slug: true,
  name: true,
  ownerLogin: true,
  createdAt: true,
} as const;

/**
 * The App's secrets are encrypted with the organization's data key and bound to the App's
 * identifier and to what each one is, so a value moved to another column, App or organization
 * cannot be decrypted there (SPEC 9).
 */
@Injectable()
export class PrismaGithubAppStore implements GithubAppStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async organizationSlug(organizationId: string): Promise<string> {
    const organization = await this.database.client.organization.findUnique({
      where: { id: organizationId },
      select: { slug: true },
    });
    if (!organization) throw new NotFoundError('organization');
    return organization.slug;
  }

  async find(organizationId: string): Promise<GithubAppMetadata | undefined> {
    const row = await this.database.client.githubApp.findUnique({
      where: { organizationId },
      select: METADATA,
    });
    return row ? { ...row, appId: Number(row.appId) } : undefined;
  }

  async startFlow(organizationId: string, flow: GithubAppFlow): Promise<void> {
    const data = {
      stateHash: new Uint8Array(flow.stateHash),
      userId: flow.userId,
      expiresAt: flow.expiresAt,
      replacesAppId: flow.replacesAppId === null ? null : BigInt(flow.replacesAppId),
    };
    await this.database.client.githubAppFlow.upsert({
      where: { organizationId },
      create: { organizationId, ...data },
      update: data,
    });
  }

  async flow(organizationId: string): Promise<GithubAppFlow | undefined> {
    const row = await this.database.client.githubAppFlow.findUnique({ where: { organizationId } });
    return row
      ? {
          stateHash: new Uint8Array(row.stateHash),
          userId: row.userId,
          expiresAt: row.expiresAt,
          replacesAppId: row.replacesAppId === null ? null : Number(row.replacesAppId),
        }
      : undefined;
  }

  async credentials(
    organizationId: string,
  ): Promise<{ appId: number; privateKey: Secret } | undefined> {
    const row = await this.database.client.githubApp.findUnique({
      where: { organizationId },
      select: { appId: true, privateKeyEnc: true },
    });
    if (!row) return undefined;
    try {
      const key = await this.envelope.decryptFor(
        `organization:${organizationId}`,
        `github-app:${String(row.appId)}:private-key`,
        Buffer.from(row.privateKeyEnc),
      );
      return { appId: Number(row.appId), privateKey: new Secret(key.toString('utf8')) };
    } catch (error: unknown) {
      // A row moved or altered no longer decrypts: the App must be connected again. A data key
      // that cannot be read reaches the caller as it is.
      if (!(error instanceof ValueDecryptionError)) throw error;
      throw new ConflictError(
        'github_app_unreadable',
        'The stored GitHub App cannot be read; connect it again.',
      );
    }
  }

  async activeInstallations(organizationId: string): Promise<number[]> {
    const rows = await this.database.client.githubInstallation.findMany({
      where: { organizationId, suspendedAt: null, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { installationId: true },
    });
    return rows.map((row) => Number(row.installationId));
  }

  async create(
    organizationId: string,
    stateHash: Uint8Array,
    app: CreatedGithubApp,
    createdBy: string,
    now: Date,
  ): Promise<StoredGithubApp | undefined> {
    // Nothing the previous App sent or was asked is recorded from here on (`holdApp`).
    await this.database.client
      .$queryRaw`SELECT pg_advisory_xact_lock(${githubAppLockKey(organizationId)})::text`;
    const where = {
      organizationId,
      stateHash: new Uint8Array(stateHash),
      userId: createdBy,
      expiresAt: { gt: now },
    };
    const flow = await this.database.client.githubAppFlow.findFirst({ where });
    if (!flow) return undefined;
    const replaced =
      flow.replacesAppId === null
        ? null
        : await this.remove(organizationId, flow.replacesAppId, now);
    // Deleted after the App it replaces, which only this flow lets go. A second completion of the
    // same flow finds nothing to end.
    const ended = await this.database.client.githubAppFlow.deleteMany({ where });
    if (ended.count !== 1) return undefined;
    const [privateKeyEnc, webhookSecretEnc, clientSecretEnc] = await Promise.all([
      this.encrypt(organizationId, app.appId, 'private-key', app.privateKey),
      this.encrypt(organizationId, app.appId, 'webhook-secret', app.webhookSecret),
      this.encrypt(organizationId, app.appId, 'client-secret', app.clientSecret),
    ]);
    try {
      await this.database.client.githubApp.create({
        data: {
          organizationId,
          appId: BigInt(app.appId),
          slug: app.slug,
          name: app.name,
          ownerLogin: app.ownerLogin,
          clientId: app.clientId,
          privateKeyEnc,
          webhookSecretEnc,
          clientSecretEnc,
          createdBy,
          createdAt: now,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictError('github_app_exists', 'This organization already has a GitHub App.');
      throw error;
    }
    return {
      app: {
        appId: app.appId,
        slug: app.slug,
        name: app.name,
        ownerLogin: app.ownerLogin,
        createdAt: now,
      },
      replaced,
    };
  }

  /**
   * Deletes the App a flow replaces, and marks its installations removed. The rows stay as
   * tombstones, as for any installation removed, so applications still name theirs.
   */
  private async remove(
    organizationId: string,
    appId: bigint,
    now: Date,
  ): Promise<StoredGithubApp['replaced']> {
    const app = await this.database.client.githubApp.findFirst({
      where: { organizationId, appId },
      select: METADATA,
    });
    if (!app) return null;
    const deleted = await this.database.client.githubApp.deleteMany({
      where: { organizationId, appId },
    });
    if (deleted.count !== 1) throw new Error('The GitHub App to replace could not be deleted.');
    const active = { organizationId, deletedAt: null };
    const installations = await this.database.client.githubInstallation.findMany({
      where: active,
      orderBy: { installationId: 'asc' },
      select: { installationId: true },
    });
    await this.database.client.githubInstallation.updateMany({
      where: active,
      data: { deletedAt: now },
    });
    return {
      ...app,
      appId: Number(app.appId),
      installations: installations.map((row) => Number(row.installationId)),
    };
  }

  private async encrypt(
    organizationId: string,
    appId: number,
    what: 'private-key' | 'webhook-secret' | 'client-secret',
    value: Secret,
  ): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(
      await this.envelope.encryptFor(
        `organization:${organizationId}`,
        `github-app:${String(appId)}:${what}`,
        Buffer.from(value.expose(), 'utf8'),
      ),
    );
  }
}
