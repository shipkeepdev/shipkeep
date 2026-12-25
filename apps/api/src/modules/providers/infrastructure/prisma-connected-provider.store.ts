import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConflictError, Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

import { ValueDecryptionError } from '../../../platform/crypto/envelope';
import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { ConnectedProviderStore, OpenedProvider } from '../application/ports';
import {
  type ConnectedProvider,
  SERVER_PROVIDERS,
  type ServerProviderName,
} from '../domain/server-provider';

/** What a read takes: never the encrypted column. */
const SHOWN = {
  id: true,
  provider: true,
  keyHint: true,
  version: true,
  triedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;
const providerName = z.enum(SERVER_PROVIDERS);

type Row = Omit<ConnectedProvider, 'provider'> & { readonly provider: string };

/**
 * A key is encrypted with the organization's data key (SPEC 9), and bound to its row, its provider
 * and its version: a row that was moved or mixed does not decrypt.
 */
@Injectable()
export class PrismaConnectedProviderStore implements ConnectedProviderStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async list(organizationId: string): Promise<ConnectedProvider[]> {
    const rows = await this.database.client.serverProvider.findMany({
      where: { organizationId },
      orderBy: { provider: 'asc' },
      select: SHOWN,
      take: SERVER_PROVIDERS.length,
    });
    return rows.map(shown);
  }

  async find(organizationId: string, id: string): Promise<ConnectedProvider | undefined> {
    const row = await this.database.client.serverProvider.findFirst({
      where: { organizationId, id },
      select: SHOWN,
    });
    return row ? shown(row) : undefined;
  }

  async named(
    organizationId: string,
    provider: ServerProviderName,
  ): Promise<ConnectedProvider | undefined> {
    const row = await this.database.client.serverProvider.findFirst({
      where: { organizationId, provider },
      select: SHOWN,
    });
    return row ? shown(row) : undefined;
  }

  async open(
    organizationId: string,
    which: Parameters<ConnectedProviderStore['open']>[1],
  ): Promise<OpenedProvider | undefined> {
    const found = await this.database.client.serverProvider.findFirst({
      where: { organizationId, ...which },
      select: { ...SHOWN, keyEnc: true },
    });
    if (!found) return undefined;
    const { keyEnc, ...row } = found;
    try {
      const value = await this.envelope.decryptFor(
        scope(organizationId),
        purpose(row),
        Buffer.from(keyEnc),
      );
      return { connected: shown(row), key: new Secret(value.toString('utf8')) };
    } catch (error: unknown) {
      // A row that was moved or altered; a database or a key that is down reaches the caller as it
      // is, to be tried again (as for registry credentials).
      if (!(error instanceof ValueDecryptionError)) throw error;
      throw new ConflictError(
        'server_provider_unreadable',
        'The key stored for this provider cannot be read: connect it again.',
      );
    }
  }

  async connect(
    organizationId: string,
    provider: ServerProviderName,
    key: Secret,
    now: Date,
  ): Promise<ConnectedProvider> {
    // Two owners may connect at once: the second one replaces the key of the first.
    await this.lock(organizationId);
    const previous = await this.database.client.serverProvider.findFirst({
      where: { organizationId, provider },
      select: { id: true, version: true },
    });
    const id = previous?.id ?? uuidv7();
    const version = (previous?.version ?? 0) + 1;
    const text = key.expose();
    const data = {
      keyHint: text.slice(-4),
      keyEnc: new Uint8Array(
        await this.envelope.encryptFor(
          scope(organizationId),
          purpose({ id, provider, version }),
          Buffer.from(text, 'utf8'),
        ),
      ),
      version,
      triedAt: now,
      updatedAt: now,
    };
    return shown(
      previous
        ? await this.database.client.serverProvider.update({
            where: { id, organizationId },
            data,
            select: SHOWN,
          })
        : await this.database.client.serverProvider.create({
            data: { ...data, id, organizationId, provider, createdAt: now },
            select: SHOWN,
          }),
    );
  }

  async remove(organizationId: string, id: string): Promise<ConnectedProvider | undefined> {
    // Another key may take the place of this one meanwhile: the audit names the one that went.
    await this.lock(organizationId);
    const removed = await this.find(organizationId, id);
    if (removed)
      await this.database.client.serverProvider.delete({ where: { id, organizationId } });
    return removed;
  }

  /** One change at a time to the keys of an organization. */
  private async lock(organizationId: string): Promise<void> {
    await this.database.client
      .$queryRaw`SELECT pg_advisory_xact_lock(${lockKey(organizationId)})::text`;
  }
}

function shown(row: Row): ConnectedProvider {
  return { ...row, provider: providerName.parse(row.provider) };
}
function scope(organizationId: string): string {
  return `organization:${organizationId}`;
}
function purpose(row: { id: string; provider: string; version: number }): string {
  return `server-provider:${row.id}:key:${String(row.version)}:${row.provider}`;
}

/** A hash collision only makes two organizations wait for each other. */
function lockKey(organizationId: string): bigint {
  const hash = createHash('sha256')
    .update(`shipkeep:server-providers:${organizationId}`)
    .digest('hex');
  return BigInt.asIntN(64, BigInt(`0x${hash.slice(0, 16)}`));
}
