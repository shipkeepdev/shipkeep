import { Injectable } from '@nestjs/common';
import { Secret } from '@shipkeep/domain';
import { v7 as uuidv7 } from 'uuid';

import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { DatabaseLogin, DatabaseLoginStore, LoginTarget } from '../application/ports';

/**
 * The logins of managed databases (ADR 0038, section 4). A password is encrypted with its
 * environment's data key, like a secret, and bound to its login (SPEC 9): it never decrypts for
 * another one. Runs in the caller's tenant transaction.
 */
@Injectable()
export class PrismaDatabaseLoginStore implements DatabaseLoginStore {
  constructor(
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
  ) {}

  async add(
    target: LoginTarget,
    name: string,
    password: Secret,
    now = new Date(),
    pending = false,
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
      data: {
        id,
        organizationId,
        databaseId,
        name,
        passwordEnc,
        createdAt: now,
        givenFrom: pending ? null : now,
      },
    });
  }

  async give({ organizationId, databaseId }: LoginTarget, now: Date): Promise<void> {
    const logins = this.database.client.databaseLogin;
    const of = { organizationId, databaseId };
    if (!(await logins.count({ where: { ...of, givenFrom: null } }))) return;
    await logins.updateMany({
      where: { ...of, givenFrom: { not: null }, retiredAt: null },
      data: { retiredAt: now },
    });
    await logins.updateMany({ where: { ...of, givenFrom: null }, data: { givenFrom: now } });
  }

  async forget(
    { organizationId, databaseId }: LoginTarget,
    which: 'pending' | 'retired',
  ): Promise<void> {
    await this.database.client.databaseLogin.deleteMany({
      where: {
        organizationId,
        databaseId,
        ...(which === 'pending' ? { givenFrom: null } : { retiredAt: { not: null } }),
      },
    });
  }

  /** Every login the engine accepts, newest first: the one in use, then those being retired. */
  async list(target: LoginTarget): Promise<DatabaseLogin[]> {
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
        givenFrom: row.givenFrom,
        retiredAt: row.retiredAt,
      })),
    );
  }
}

function scope(target: LoginTarget): string {
  return `environment:${target.environmentId}`;
}
function purpose(loginId: string): string {
  return `database-login:${loginId}`;
}
