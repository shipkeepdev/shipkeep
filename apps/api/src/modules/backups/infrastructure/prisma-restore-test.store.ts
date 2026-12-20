import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { RestoreTestStore } from '../application/ports';
import {
  lastTest,
  type LastTest,
  type RestoreTest,
  storedRestoreTest,
} from '../domain/restore-test';

/** When the backup a test was made with was asked (`lastTest`). */
const LAST = { backup: { select: { createdAt: true } } } as const;

@Injectable()
export class PrismaRestoreTestStore implements RestoreTestStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async insert(test: RestoreTest): Promise<void> {
    await this.database.client.restoreTest.createMany({
      data: {
        ...test,
        memoryBytes: BigInt(test.memoryBytes),
        diskBytes: BigInt(test.diskBytes),
        expectedTables: test.expectedTables === null ? null : BigInt(test.expectedTables),
        foundTables: test.foundTables === null ? null : BigInt(test.foundTables),
      },
    });
  }

  async lock(backupId: string): Promise<RestoreTest | undefined> {
    await this.database.client.$queryRaw`
      SELECT backup_id FROM restore_tests WHERE backup_id = ${backupId}::uuid FOR UPDATE`;
    return (await this.of([backupId])).get(backupId);
  }

  async of(backupIds: readonly string[]): Promise<Map<string, RestoreTest>> {
    const rows = await this.database.client.restoreTest.findMany({
      where: { backupId: { in: [...backupIds] } },
    });
    return new Map(rows.map((row) => [row.backupId, storedRestoreTest(row)]));
  }

  async last(databaseId: string): Promise<(RestoreTest & LastTest) | undefined> {
    const row = await this.database.client.restoreTest.findFirst({
      where: { databaseId },
      orderBy: { ordinal: 'desc' },
      include: LAST,
    });
    return row ? lastTest(row) : undefined;
  }

  async byAction(actionId: string): Promise<RestoreTest | undefined> {
    const row = await this.database.client.restoreTest.findFirst({
      where: { actionId, state: 'running' },
    });
    return row ? storedRestoreTest(row) : undefined;
  }

  async change(
    backupId: string,
    { foundTables, ...change }: Parameters<RestoreTestStore['change']>[1],
    now: Date,
  ): Promise<void> {
    await this.database.client.restoreTest.updateMany({
      where: { backupId },
      data: {
        ...change,
        ...(foundTables === undefined
          ? {}
          : { foundTables: foundTables === null ? null : BigInt(foundTables) }),
        updatedAt: now,
      },
    });
  }

  async leftOn(nodeId: string): Promise<string[]> {
    const rows = await this.database.client.restoreTest.findMany({
      where: { nodeId, clearedAt: null },
      select: { backupId: true },
    });
    return rows.map(({ backupId }) => backupId);
  }

  async usedBytes(databaseId: string): Promise<number | null> {
    const volume = await this.database.client.volume.findFirst({
      where: { databaseId, detachedAt: null },
      select: { usedBytes: true },
    });
    const used = volume?.usedBytes ?? null;
    return used === null ? null : Number(used);
  }
}

/** What a row needs to be read as the last test of a database. */
