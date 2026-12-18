import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { LegalAcceptanceRecord, LegalStore } from '../application/legal-store';

/**
 * `legal_acceptances` (ADR 0037, section 9). The runtime role may only read and insert, and row
 * security keeps an organization's rows to its own tenant context.
 */
@Injectable()
export class PrismaLegalStore implements LegalStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  tenant<T>(organizationId: string, operation: () => Promise<T>): Promise<T> {
    return this.database.runTenant(organizationId, operation);
  }

  async accountAccepted(userId: string, version: string): Promise<boolean> {
    const row = await this.database.client.legalAcceptance.findFirst({
      where: { userId, document: 'terms', organizationId: null, version },
      select: { id: true },
    });
    return row !== null;
  }

  async organizationAccepted(organizationId: string, version: string): Promise<boolean> {
    const row = await this.database.client.legalAcceptance.findFirst({
      where: { organizationId, document: 'dpa', version },
      select: { id: true },
    });
    return row !== null;
  }

  async append(record: LegalAcceptanceRecord): Promise<boolean> {
    // ON CONFLICT DO NOTHING on the partial unique indexes: once per version, and a replay never
    // aborts the surrounding transaction.
    const { count } = await this.database.client.legalAcceptance.createMany({
      data: [record],
      skipDuplicates: true,
    });
    return count === 1;
  }
}
