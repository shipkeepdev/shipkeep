import { Injectable } from '@nestjs/common';

import type { DataEncryptionKey } from '../prisma/generated/client';
import { PrismaService } from '../prisma/prisma.service';

import type { DataKeyStore, StoredDataKey } from './data-key-store';

@Injectable()
export class PrismaDataKeyStore implements DataKeyStore {
  constructor(private readonly prisma: PrismaService) {}

  async find(scope: string): Promise<StoredDataKey | undefined> {
    const row = await this.prisma.dataEncryptionKey.findUnique({ where: { scope } });
    return row ? stored(row) : undefined;
  }

  async latest(): Promise<StoredDataKey | undefined> {
    const row = await this.prisma.dataEncryptionKey.findFirst({ orderBy: { kekVersion: 'desc' } });
    return row ? stored(row) : undefined;
  }

  async insert(key: StoredDataKey & { id: string }): Promise<void> {
    // The unique index on `scope` makes a concurrent insert fail, which EnvelopeService handles. A
    // rotation holds the table: this waits for it, then reads what it wrote.
    const inserted = await this.prisma.$executeRaw`
      INSERT INTO data_encryption_keys (id, scope, wrapped_key, kek_version)
      SELECT ${key.id}::uuid, ${key.scope}, ${new Uint8Array(key.wrappedKey)}, ${key.kekVersion}::int
      WHERE NOT EXISTS (
        SELECT 1 FROM data_encryption_keys WHERE kek_version > ${key.kekVersion}::int
      )`;
    if (inserted !== 1)
      throw new Error(
        'the key-encryption key was replaced since the control plane started: restart it',
      );
  }

  async scopes(prefix: string, after: string | undefined, limit: number): Promise<string[]> {
    const rows = await this.prisma.dataEncryptionKey.findMany({
      where: { scope: { startsWith: prefix, ...(after ? { gt: after } : {}) } },
      orderBy: { scope: 'asc' },
      take: limit,
      select: { scope: true },
    });
    return rows.map(({ scope }) => scope);
  }
}

function stored(row: DataEncryptionKey): StoredDataKey {
  return {
    scope: row.scope,
    wrappedKey: Buffer.from(row.wrappedKey),
    kekVersion: row.kekVersion,
  };
}
