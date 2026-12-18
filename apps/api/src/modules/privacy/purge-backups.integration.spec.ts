import { Client } from 'pg';

import { tenantHttpFixture } from '../../testing/tenant-http';
import { ConfirmationCommands } from '../confirmations/application/confirmation-commands';
import { OBSERVABILITY_ERASER, type ObservabilityEraser } from '../observability/application/ports';
import { REGISTRY_STORAGE, type RegistryStorage } from '../registries/application/ports';
import { auditLog } from '../../testing/audit-log';

import { AccountDeletion } from './application/account-deletion';
import { BackupRecords } from './application/backup-records';
import { OrganizationDeletion } from './application/organization-deletion';
import { PurgeRunner } from './application/purge-runner';

const emptyRegistry: RegistryStorage = {
  repositories: () => Promise.resolve([]),
  tags: () => Promise.resolve([]),
  deleteTag: () => Promise.resolve(false),
  manifest: () => Promise.resolve(undefined),
};
const eraser: ObservabilityEraser = {
  deleteMetrics: () => Promise.resolve('deleted'),
  deleteLogs: () => Promise.resolve('deleted'),
};

/**
 * A purge never runs ahead of the backups (ADR 0037, section 8): once one succeeded on the
 * installation, a due purge waits until a backup that began after the request has succeeded, so
 * that no archive a restore may use holds what the purge erased. `--now` means "at the next backup".
 */
describe('purges and backups against PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  const SYSTEM = { kind: 'system' as const };

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: REGISTRY_STORAGE, value: emptyRegistry },
      { token: OBSERVABILITY_ERASER, value: eraser },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });

  const exists = async (table: 'users' | 'organizations', id: string) =>
    (await admin.query(`SELECT 1 FROM ${table} WHERE id = $1`, [id])).rowCount === 1;
  const deleteAccountNow = async (actor: 'member' | 'admin' | 'projectAdmin') => {
    const context = { ...fixture.owner, userId: fixture.actors[actor].id, securityVersion: 0 };
    const confirmation = await fixture.app.get(ConfirmationCommands).issueForAccount(context, {
      action: 'account.delete',
      target: context.userId,
      typedName: fixture.actors[actor].email,
    });
    await fixture.app
      .get(AccountDeletion)
      .request(context, fixture.password, {}, confirmation.token);
    // As the operator's `--now` asks: due at once.
    await admin.query('UPDATE users SET purge_at = deletion_requested_at WHERE id = $1', [
      context.userId,
    ]);
    return context.userId;
  };

  it('purges at once on an installation where no backup ever succeeded', async () => {
    // A run that began and never succeeded holds no archive.
    await fixture.app.get(BackupRecords).started(SYSTEM);
    const id = await deleteAccountNow('member');
    expect((await fixture.app.get(PurgeRunner).run()).purged).toBe(1);
    expect(await exists('users', id)).toBe(false);
  });

  it('waits for a backup that began after the request, and purges once it succeeded', async () => {
    const backups = fixture.app.get(BackupRecords);
    // That earlier run succeeds now: the installation has an archive.
    expect(await backups.succeeded(SYSTEM)).toBeInstanceOf(Date);
    // A backup began before the request, and succeeds after it: it does not hold the request.
    await backups.started(SYSTEM);
    const id = await deleteAccountNow('admin');
    expect(await backups.succeeded(SYSTEM)).toBeInstanceOf(Date);
    const waiting = await fixture.prisma.$queryRaw<{ outcome: unknown }[]>`
      SELECT shipkeep_purge('account', ${id}::uuid) AS outcome`;
    expect(waiting[0]?.outcome).toMatchObject({ purged: false, reason: 'awaiting_backup' });
    expect((await fixture.app.get(PurgeRunner).run()).waiting).toBe(1);
    expect(await exists('users', id)).toBe(true);
    // One that begins after it, but has not succeeded yet, does not either.
    await backups.started(SYSTEM);
    expect((await fixture.app.get(PurgeRunner).run()).purged).toBe(0);
    // Once it succeeded, the purge runs.
    expect(await backups.succeeded(SYSTEM)).toBeInstanceOf(Date);
    expect((await fixture.app.get(PurgeRunner).run()).purged).toBe(1);
    expect(await exists('users', id)).toBe(false);
  });

  it('holds an organization’s purge until such a backup too', async () => {
    const organizationId = fixture.foreignId;
    await fixture.app
      .get(OrganizationDeletion)
      .requestAsOperator(organizationId, SYSTEM, { immediately: true });
    // Its steps outside PostgreSQL run; the database step waits for the backup.
    expect((await fixture.app.get(PurgeRunner).run()).organizations).toEqual({
      purged: 0,
      waiting: 1,
      failed: 0,
    });
    expect(await exists('organizations', organizationId)).toBe(true);
    const backups = fixture.app.get(BackupRecords);
    await backups.started(SYSTEM);
    await backups.succeeded(SYSTEM);
    expect((await fixture.app.get(PurgeRunner).run()).organizations.purged).toBe(1);
    expect(await exists('organizations', organizationId)).toBe(false);
  });

  it('records the runs audited, and nothing when no run began', async () => {
    await admin.query('DELETE FROM backup_runs WHERE succeeded_at IS NULL');
    expect(await fixture.app.get(BackupRecords).succeeded(SYSTEM)).toBeNull();
    const events = await auditLog().findMany({
      where: { action: { in: ['backup.started', 'backup.succeeded'] } },
    });
    expect(events.length).toBeGreaterThanOrEqual(6);
    expect(events.every((event) => event.organizationId === null)).toBe(true);
    // The runtime role writes runs through the two functions only.
    await expect(
      fixture.prisma.$executeRaw`INSERT INTO backup_runs (id, started_at, succeeded_at)
        VALUES (gen_random_uuid(), now(), now())`,
    ).rejects.toThrow();
    await expect(fixture.prisma.$queryRaw`SELECT * FROM backup_runs`).rejects.toThrow();
  });
});
