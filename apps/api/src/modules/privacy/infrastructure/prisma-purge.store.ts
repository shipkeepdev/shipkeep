import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../../platform/prisma/prisma.service';
import type { PurgeStore } from '../application/ports';
import { type PurgeOutcome, purgeOutcome } from '../domain/privacy';

/** A large account or organization may take a while to purge: one transaction, generously timed. */
const PURGE_TIMEOUT_MS = 120_000;

@Injectable()
export class PrismaPurgeStore implements PurgeStore {
  constructor(private readonly prisma: PrismaService) {}

  async dueAccounts(now: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.user.findMany({
      where: { status: 'deleting', purgeAt: { lte: now } },
      select: { id: true },
      orderBy: [{ purgeAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  purgeAccount(userId: string): Promise<PurgeOutcome> {
    return this.purge('account', userId);
  }

  async dueOrganizations(
    now: Date,
    limit: number,
  ): Promise<{ id: string; deletionRequestedAt: Date }[]> {
    // Organizations are under row security: a function of the migration role lists the due ones.
    const rows = await this.prisma.$queryRaw<{ id: string; deletion_requested_at: Date }[]>`
      SELECT id, deletion_requested_at FROM shipkeep_due_organizations(${now}, ${limit}::integer)`;
    return rows.map((row) => ({ id: row.id, deletionRequestedAt: row.deletion_requested_at }));
  }

  purgeOrganization(organizationId: string): Promise<PurgeOutcome> {
    return this.purge('organization', organizationId);
  }

  /**
   * One call of the purge function, in its own transaction: it changes rows on the runtime role's
   * behalf and checks for itself that the purge is due. Its own deferred checks (an organization
   * keeps an owner) run at commit, in the same transaction.
   */
  private async purge(kind: 'account' | 'organization', id: string): Promise<PurgeOutcome> {
    const rows = await this.prisma.$transaction(
      (client) =>
        client.$queryRaw<
          { outcome: unknown }[]
        >`SELECT shipkeep_purge(${kind}, ${id}::uuid) AS outcome`,
      { maxWait: 5000, timeout: PURGE_TIMEOUT_MS },
    );
    const outcome = purgeOutcome(rows.at(0)?.outcome);
    if (!outcome) throw new Error('unexpected purge outcome');
    return outcome;
  }
}
