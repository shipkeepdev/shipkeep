import { Injectable } from '@nestjs/common';

import type { RestoreTest as Row } from '../../../platform/prisma/generated/client';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { RestoreTestStore } from '../application/ports';
import {
  type LastTest,
  RESTORE_TEST_STATES,
  type RestoreTest,
  storedTestReason,
} from '../domain/restore-test';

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
    return new Map(rows.map((row) => [row.backupId, storedTest(row)]));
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
    return row ? storedTest(row) : undefined;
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
export const LAST = { backup: { select: { createdAt: true } } } as const;
export function lastTest({
  backup,
  ...row
}: Row & { backup: { createdAt: Date } }): RestoreTest & LastTest {
  return { ...storedTest(row), backupAt: backup.createdAt };
}

function storedTest({ ordinal: _order, ...row }: Row): RestoreTest {
  return {
    ...row,
    // The column's CHECK holds the same list.
    state: RESTORE_TEST_STATES.find((state) => state === row.state) ?? 'skipped',
    reason: storedTestReason(row.reason),
    memoryBytes: Number(row.memoryBytes),
    diskBytes: Number(row.diskBytes),
    expectedTables: row.expectedTables === null ? null : Number(row.expectedTables),
    foundTables: row.foundTables === null ? null : Number(row.foundTables),
  };
}
