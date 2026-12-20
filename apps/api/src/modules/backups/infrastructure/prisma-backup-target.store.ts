import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConflictError, Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

import { ValueDecryptionError } from '../../../platform/crypto/envelope';
import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { BackupTargetStore } from '../application/ports';
import {
  accessKeyHint,
  BACKUP_RETENTIONS,
  type BackupCredentials,
  type BackupKeyPair,
  type BackupLocation,
  type BackupRetention,
  type BackupTarget,
  MAX_BACKUP_TARGETS,
} from '../domain/backup-target';

/** What a read of a target takes: never the two encrypted columns. */
const SHOWN = {
  id: true,
  name: true,
  endpoint: true,
  region: true,
  bucket: true,
  prefix: true,
  pathStyle: true,
  retention: true,
  isDefault: true,
  accessKeyHint: true,
  version: true,
  recipient: true,
  testedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;
const retention = z.enum(BACKUP_RETENTIONS);
const credentialsSchema = z.object({ accessKeyId: z.string(), secretAccessKey: z.string() });

type Row = Omit<BackupTarget, 'retention'> & { readonly retention: string };

/**
 * Credentials and identities are encrypted with the organization's data key (SPEC 9). Credentials
 * are bound to the target, the bucket and their version, and an identity to its target and public
 * key, so a row that was moved, mixed or pointed elsewhere does not decrypt.
 */
@Injectable()
export class PrismaBackupTargetStore implements BackupTargetStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async lock(organizationId: string): Promise<void> {
    await this.database.client
      .$queryRaw`SELECT pg_advisory_xact_lock(${lockKey(organizationId)})::text`;
  }

  async list(organizationId: string): Promise<BackupTarget[]> {
    const rows = await this.database.client.backupTarget.findMany({
      where: { organizationId },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: SHOWN,
      take: MAX_BACKUP_TARGETS,
    });
    return rows.map(shown);
  }

  async find(organizationId: string, id: string): Promise<BackupTarget | undefined> {
    const row = await this.database.client.backupTarget.findFirst({
      where: { organizationId, id },
      select: SHOWN,
    });
    return row ? shown(row) : undefined;
  }

  async insert(
    organizationId: string,
    target: BackupLocation & {
      readonly name: string;
      readonly retention: BackupRetention;
      readonly isDefault: boolean;
    },
    secrets: { readonly credentials: BackupCredentials; readonly keys: BackupKeyPair },
    now: Date,
  ): Promise<BackupTarget> {
    const id = uuidv7();
    const version = 1;
    const { recipient, identity } = secrets.keys;
    const row = {
      id,
      name: target.name,
      endpoint: target.endpoint,
      region: target.region,
      bucket: target.bucket,
      prefix: target.prefix,
      pathStyle: target.pathStyle,
      retention: target.retention,
      isDefault: target.isDefault,
      accessKeyHint: accessKeyHint(secrets.credentials.accessKeyId),
      version,
      recipient,
      testedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    await this.database.client.backupTarget.create({
      data: {
        ...row,
        organizationId,
        credentialsEnc: await this.sealed(organizationId, { ...row }, secrets.credentials),
        identityEnc: new Uint8Array(
          await this.envelope.encryptFor(
            scope(organizationId),
            identityPurpose(id, recipient),
            Buffer.from(identity.expose(), 'utf8'),
          ),
        ),
      },
    });
    return row;
  }

  async update(
    organizationId: string,
    current: BackupTarget,
    change: {
      readonly name: string;
      readonly retention: BackupRetention;
      readonly credentials?: BackupCredentials | undefined;
      readonly tested: boolean;
    },
    now: Date,
  ): Promise<BackupTarget | undefined> {
    const version = current.version + (change.credentials ? 1 : 0);
    const next = {
      name: change.name,
      retention: change.retention,
      version,
      ...(change.tested ? { testedAt: now } : {}),
      ...(change.credentials
        ? { accessKeyHint: accessKeyHint(change.credentials.accessKeyId) }
        : {}),
      updatedAt: now,
    };
    // The credentials that were tested are the ones replaced or kept: compare-and-swap on their
    // version and on the retention they were tested for. On the name too: a change writes it back,
    // and would undo a rename made during its test.
    const updated = await this.database.client.backupTarget.updateMany({
      where: {
        organizationId,
        id: current.id,
        name: current.name,
        version: current.version,
        retention: current.retention,
      },
      data: {
        ...next,
        ...(change.credentials
          ? {
              credentialsEnc: await this.sealed(
                organizationId,
                { ...current, version },
                change.credentials,
              ),
            }
          : {}),
      },
    });
    return updated.count === 1 ? this.find(organizationId, current.id) : undefined;
  }

  async makeDefault(organizationId: string, id: string, now: Date): Promise<void> {
    // The index allows one default at each moment: the previous one gives way first.
    await this.database.client.backupTarget.updateMany({
      where: { organizationId, isDefault: true },
      data: { isDefault: false, updatedAt: now },
    });
    await this.database.client.backupTarget.updateMany({
      where: { organizationId, id },
      data: { isDefault: true, updatedAt: now },
    });
  }

  async remove(organizationId: string, id: string): Promise<void> {
    await this.database.client.backupTarget.deleteMany({ where: { organizationId, id } });
  }

  async credentials(organizationId: string, id: string): Promise<BackupCredentials | undefined> {
    const row = await this.database.client.backupTarget.findFirst({
      where: { organizationId, id },
      select: { id: true, endpoint: true, bucket: true, version: true, credentialsEnc: true },
    });
    if (!row) return undefined;
    const text = await this.opened(organizationId, credentialsPurpose(row), row.credentialsEnc);
    const { accessKeyId, secretAccessKey } = credentialsSchema.parse(JSON.parse(text));
    return { accessKeyId, secretAccessKey: new Secret(secretAccessKey) };
  }

  async identity(organizationId: string, id: string): Promise<Secret | undefined> {
    const row = await this.database.client.backupTarget.findFirst({
      where: { organizationId, id },
      select: { recipient: true, identityEnc: true },
    });
    return row
      ? new Secret(
          await this.opened(organizationId, identityPurpose(id, row.recipient), row.identityEnc),
        )
      : undefined;
  }

  private async sealed(
    organizationId: string,
    target: Located,
    credentials: BackupCredentials,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const text = JSON.stringify({
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey.expose(),
    });
    return new Uint8Array(
      await this.envelope.encryptFor(
        scope(organizationId),
        credentialsPurpose(target),
        Buffer.from(text, 'utf8'),
      ),
    );
  }

  private async opened(organizationId: string, purpose: string, blob: Uint8Array): Promise<string> {
    try {
      const value = await this.envelope.decryptFor(
        scope(organizationId),
        purpose,
        Buffer.from(blob),
      );
      return value.toString('utf8');
    } catch (error: unknown) {
      // A row that was moved or altered; a database or a key that is down reaches the caller as it
      // is, to be tried again (as for registry credentials).
      if (!(error instanceof ValueDecryptionError)) throw error;
      throw new ConflictError(
        'backup_target_unreadable',
        'What is stored for this backup target cannot be read: store its credentials again.',
      );
    }
  }
}

type Located = Pick<BackupTarget, 'id' | 'endpoint' | 'bucket' | 'version'>;

function shown(row: Row): BackupTarget {
  return { ...row, retention: retention.parse(row.retention) };
}
function scope(organizationId: string): string {
  return `organization:${organizationId}`;
}
function credentialsPurpose(target: Located): string {
  return `backup-target:${target.id}:credentials:${String(target.version)}:${target.endpoint}/${target.bucket}`;
}
function identityPurpose(id: string, recipient: string): string {
  return `backup-target:${id}:identity:${recipient}`;
}

/** A hash collision only makes two organizations wait for each other. */
function lockKey(organizationId: string): bigint {
  const hash = createHash('sha256')
    .update(`shipkeep:backup-targets:${organizationId}`)
    .digest('hex');
  return BigInt.asIntN(64, BigInt(`0x${hash.slice(0, 16)}`));
}
