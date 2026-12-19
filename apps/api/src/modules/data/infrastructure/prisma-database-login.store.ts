import { Injectable } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';

export interface DatabaseTarget {
  readonly organizationId: string;
  readonly environmentId: string;
  readonly databaseId: string;
}

/** A login of a database's engine, with its password decrypted. */
export interface DatabaseLogin {
  readonly name: string;
  readonly password: Secret;
  /** Since when a rotation replaced it; null for the one in use. */
  readonly retiredAt: Date | null;
}

/**
 * The logins of managed databases (ADR 0038, section 4). A password is encrypted with its
 * environment's data key, like a secret, and bound to its login (SPEC 9): it never decrypts for
 * another one. Runs in the caller's tenant transaction.
 */
@Injectable()
export class PrismaDatabaseLoginStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async add(
    target: DatabaseTarget,
    name: string,
    password: Secret,
    now = new Date(),
  ): Promise<void> {
    const id = uuidv7();
    const passwordEnc = new Uint8Array(
      await this.envelope.encryptFor(
        scope(target),
        purpose(id),
        Buffer.from(password.expose(), 'utf8'),
      ),
    );
    const { organizationId, databaseId } = target;
    await this.database.client.databaseLogin.createMany({
      data: { id, organizationId, databaseId, name, passwordEnc, createdAt: now },
    });
  }

  /** Every login the engine accepts, newest first: the one in use, then those being retired. */
  async list(target: DatabaseTarget): Promise<DatabaseLogin[]> {
    const { organizationId, databaseId } = target;
    const rows = await this.database.client.databaseLogin.findMany({
      where: { organizationId, databaseId },
      orderBy: { id: 'desc' },
    });
    return Promise.all(
      rows.map(async (row) => ({
        name: row.name,
        password: new Secret(
          (
            await this.envelope.decryptFor(
              scope(target),
              purpose(row.id),
              Buffer.from(row.passwordEnc),
            )
          ).toString('utf8'),
        ),
        retiredAt: row.retiredAt,
      })),
    );
  }
}

function scope(target: DatabaseTarget): string {
  return `environment:${target.environmentId}`;
}
function purpose(loginId: string): string {
  return `database-login:${loginId}`;
}
