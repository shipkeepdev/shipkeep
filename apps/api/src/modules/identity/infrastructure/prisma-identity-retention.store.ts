import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { IdentityRetentionStore } from '../application/identity-retention';

@Injectable()
export class PrismaIdentityRetentionStore implements IdentityRetentionStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  transaction<T>(operation: () => Promise<T>): Promise<T> {
    return this.database.run(operation);
  }

  deleteEndedSessions(endedBefore: Date, lastSeenBefore: Date, limit: number): Promise<number> {
    return this.database.client.$executeRaw`
      DELETE FROM user_sessions WHERE id IN (
        SELECT id FROM user_sessions
        WHERE revoked_at < ${endedBefore} OR expires_at < ${endedBefore}
          OR last_seen_at < ${lastSeenBefore}
        LIMIT ${limit}::integer)`;
  }

  deleteExpiredLinks(expiredBefore: Date, limit: number): Promise<number> {
    return this.database.client.$executeRaw`
      DELETE FROM identity_tokens WHERE id IN (
        SELECT id FROM identity_tokens WHERE expires_at < ${expiredBefore} LIMIT ${limit}::integer)`;
  }

  async unconfirmedAccounts(
    createdBefore: Date,
    now: Date,
    after: string | null,
    limit: number,
  ): Promise<string[]> {
    const rows = await this.database.client.user.findMany({
      where: { ...unconfirmed(createdBefore, now), ...(after ? { id: { gt: after } } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  async deleteUnconfirmedAccount(id: string, createdBefore: Date, now: Date): Promise<boolean> {
    // Every account command takes this lock first: one that confirms the address meanwhile wins.
    await this.database.client.$queryRaw`SELECT id FROM users WHERE id = ${id}::uuid FOR UPDATE`;
    const { count } = await this.database.client.user.deleteMany({
      where: { id, ...unconfirmed(createdBefore, now) },
    });
    return count === 1;
  }
}

/** Never confirmed, never a member of anything, and without a link that still works. */
function unconfirmed(createdBefore: Date, now: Date) {
  return {
    status: 'pending',
    emailVerifiedAt: null,
    createdAt: { lt: createdBefore },
    memberships: { none: {} },
    identityTokens: { none: { usedAt: null, expiresAt: { gt: now } } },
  };
}
