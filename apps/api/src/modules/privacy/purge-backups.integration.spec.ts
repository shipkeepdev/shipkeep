import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { tenantHttpFixture } from '../../testing/tenant-http';
import { ConfirmationCommands } from '../confirmations/application/confirmation-commands';
import { OBSERVABILITY_ERASER, type ObservabilityEraser } from '../observability/application/ports';
import { REGISTRY_STORAGE, type RegistryStorage } from '../registries/application/ports';
import { auditLog } from '../../testing/audit-log';

import { AccountDeletion } from './application/account-deletion';
import { BackupRecords } from './application/backup-records';
import { OrganizationDeletion } from './application/organization-deletion';
import { PurgeRunner } from './application/purge-runner';

/** What the purge asked of the stores outside PostgreSQL, in order. */
const outside: string[] = [];
const emptyRegistry: RegistryStorage = {
  repositories: () => {
    outside.push('registry');
    return Promise.resolve([]);
  },
  tags: () => Promise.resolve([]),
  deleteTag: () => Promise.resolve(false),
  manifest: () => Promise.resolve(undefined),
  keepTag: () => Promise.resolve('gone'),
};
const eraser: ObservabilityEraser = {
  deleteMetrics: (organizationId) => {
    outside.push(`metrics:${organizationId}`);
    return Promise.resolve('deleted');
  },
  deleteLogs: (organizationId) => {
    outside.push(`logs:${organizationId}`);
    return Promise.resolve('deleted');
  },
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

  /** A run that began first, and whose archive is stored later on. */
  let earlier: { id: string; startedAt: Date };

  it('purges at once on an installation where no backup ever succeeded', async () => {
    // A run that began and never succeeded holds no archive.
    earlier = await fixture.app.get(BackupRecords).started(SYSTEM);
    const id = await deleteAccountNow('member');
    expect((await fixture.app.get(PurgeRunner).run()).purged).toBe(1);
    expect(await exists('users', id)).toBe(false);
  });

  it('waits for a backup that began after the request, and purges once it succeeded', async () => {
    const backups = fixture.app.get(BackupRecords);
    // That earlier run succeeds now: the installation has an archive.
    expect(await backups.succeeded(earlier.id, SYSTEM)).toEqual(earlier.startedAt);
    // A backup began before the request, and succeeds after it: it does not hold the request.
    const before = await backups.started(SYSTEM);
    const id = await deleteAccountNow('admin');
    expect(await backups.succeeded(before.id, SYSTEM)).toEqual(before.startedAt);
    const waiting = await fixture.prisma.$queryRaw<{ outcome: unknown }[]>`
      SELECT shipkeep_purge('account', ${id}::uuid) AS outcome`;
    expect(waiting[0]?.outcome).toMatchObject({ purged: false, reason: 'awaiting_backup' });
    expect((await fixture.app.get(PurgeRunner).run()).waiting).toBe(1);
    expect(await exists('users', id)).toBe(true);
    // One that begins after it, but has not succeeded yet, does not either.
    const after = await backups.started(SYSTEM);
    expect((await fixture.app.get(PurgeRunner).run()).purged).toBe(0);
    // Once it succeeded, the purge runs.
    expect(await backups.succeeded(after.id, SYSTEM)).toEqual(after.startedAt);
    expect((await fixture.app.get(PurgeRunner).run()).purged).toBe(1);
    expect(await exists('users', id)).toBe(false);
  });

  it('holds an organization’s purge until such a backup too', async () => {
    const organizationId = fixture.foreignId;
    await fixture.app
      .get(OrganizationDeletion)
      .requestAsOperator(organizationId, SYSTEM, { immediately: true });
    outside.length = 0;
    // Due, but no backup holds the request yet: nothing outside PostgreSQL is touched either. A
    // restore of the newest archive would bring back its rows, and they would name registry tags,
    // series and log lines already gone.
    expect((await fixture.app.get(PurgeRunner).run()).organizations).toEqual({
      purged: 0,
      waiting: 0,
      failed: 0,
    });
    expect(outside).toEqual([]);
    expect(
      (
        await admin.query('SELECT 1 FROM external_operations WHERE organization_id = $1', [
          organizationId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(await exists('organizations', organizationId)).toBe(true);
    const backups = fixture.app.get(BackupRecords);
    await backups.succeeded((await backups.started(SYSTEM)).id, SYSTEM);
    // Once such a backup succeeded, its steps outside PostgreSQL run, then PostgreSQL's.
    expect((await fixture.app.get(PurgeRunner).run()).organizations.purged).toBe(1);
    expect(outside).toEqual(['registry', `metrics:${organizationId}`, `logs:${organizationId}`]);
    expect(await exists('organizations', organizationId)).toBe(false);
  });

  it('marks the run that names itself, and only it', async () => {
    const backups = fixture.app.get(BackupRecords);
    const first = await backups.started(SYSTEM);
    const second = await backups.started(SYSTEM);
    const state = async () =>
      (
        await admin.query<{ id: string; succeeded: boolean }>(
          'SELECT id, succeeded_at IS NOT NULL AS succeeded FROM backup_runs WHERE id = ANY($1) ORDER BY started_at',
          [[first.id, second.id]],
        )
      ).rows;
    // The second's archive is stored first: the first, which began earlier, stays waiting. A
    // success never takes another run's start, so an archive vouches only for its own.
    expect(await backups.succeeded(second.id, SYSTEM)).toEqual(second.startedAt);
    expect(await state()).toEqual([
      { id: first.id, succeeded: false },
      { id: second.id, succeeded: true },
    ]);
    // Marked once; an unknown run marks nothing.
    expect(await backups.succeeded(second.id, SYSTEM)).toBeNull();
    expect(await backups.succeeded(uuidv7(), SYSTEM)).toBeNull();
    // Nor does a run that began more than a day ago: its archive is not the one being stored.
    await admin.query(
      "UPDATE backup_runs SET started_at = started_at - interval '2 days' WHERE id = $1",
      [first.id],
    );
    expect(await backups.succeeded(first.id, SYSTEM)).toBeNull();
    expect(await state()).toEqual([
      { id: first.id, succeeded: false },
      { id: second.id, succeeded: true },
    ]);
  });

  it('records the runs audited, and nothing for a run it does not know', async () => {
    await admin.query('DELETE FROM backup_runs WHERE succeeded_at IS NULL');
    expect(await fixture.app.get(BackupRecords).succeeded(uuidv7(), SYSTEM)).toBeNull();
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

  /**
   * The gate compares a request's time with a run's start. A request whose transaction began
   * before a run's start but committed after its dump's snapshot would be missing from that
   * archive, yet look covered by it. A lock orders them: a deletion request holds it shared, a
   * backup's start exclusively, and each reads its time once it holds it.
   */
  describe('a deletion request and a backup start, ordered by a lock', () => {
    const connect = async () => {
      const client = new Client({ connectionString: fixture.databaseUrl });
      await client.connect();
      return client;
    };
    /** Sessions waiting for an advisory lock, as PostgreSQL reports them. */
    const waiting = async () =>
      Number(
        (
          await admin.query<{ n: string }>(
            "SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'",
          )
        ).rows.at(0)?.n,
      );
    const started = (client: Client) =>
      client.query<{ started: Date }>('SELECT started FROM shipkeep_backup_started()');
    const requested = (client: Client) =>
      client.query<{ at: Date }>('SELECT shipkeep_deletion_requested_at() AS at');

    it('has a start wait for the commit of a request that held the lock first', async () => {
      const [request, backup] = [await connect(), await connect()];
      try {
        await request.query('BEGIN');
        expect((await requested(request)).rows.at(0)?.at).toBeInstanceOf(Date);
        const start = started(backup);
        // The start waits for the request's transaction: its dump will hold the request.
        await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
        const committing = (
          await request.query<{ now: Date }>(
            "SELECT date_trunc('milliseconds', clock_timestamp()) AS now",
          )
        ).rows.at(0)?.now;
        await request.query('COMMIT');
        // It takes its time once it holds the lock. That time is not always later than the
        // request's, which is rounded up where a start is rounded down (the next test).
        const run = (await start).rows.at(0)?.started;
        expect(run?.getTime()).toBeGreaterThanOrEqual(committing?.getTime() ?? Infinity);
      } finally {
        await request.end();
        await backup.end();
      }
    });

    it('counts a run for a request only when it began later, never in the same millisecond', async () => {
      const client = await connect();
      try {
        await client.query('BEGIN');
        // Ahead of every other run, so that this one alone decides; nothing of it is kept.
        await client.query(
          `INSERT INTO backup_runs (id, started_at, succeeded_at)
           SELECT gen_random_uuid(), at, at FROM (SELECT date_trunc('hour', now()) + interval '2 hours' AS at) t`,
        );
        const counts = (
          await client.query<{ before: boolean; same: boolean; after: boolean }>(
            `SELECT shipkeep_backed_up_since(at - interval '1 millisecond') AS before,
               shipkeep_backed_up_since(at) AS same,
               shipkeep_backed_up_since(at + interval '1 millisecond') AS after
             FROM (SELECT date_trunc('hour', now()) + interval '2 hours' AS at) t`,
          )
        ).rows.at(0);
        expect(counts).toEqual({ before: true, same: false, after: false });
      } finally {
        await client.query('ROLLBACK');
        await client.end();
      }
    });

    it('dates a request that waited for a start after it, so that run does not count it', async () => {
      const [request, backup] = [await connect(), await connect()];
      try {
        await backup.query('BEGIN');
        const run = (await started(backup)).rows.at(0)?.started;
        const pending = requested(request);
        await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
        await backup.query('COMMIT');
        const at = (await pending).rows.at(0)?.at;
        expect(at?.getTime()).toBeGreaterThan(run?.getTime() ?? Infinity);
      } finally {
        await request.end();
        await backup.end();
      }
    });

    it('takes the lock for every deletion request, and dates it with the database clock', async () => {
      const backup = await connect();
      const id = fixture.actors.outsider.id;
      try {
        await backup.query('BEGIN');
        const run = (await started(backup)).rows.at(0)?.started;
        const request = fixture.app
          .get(AccountDeletion)
          .requestAsOperator(id, SYSTEM, { immediately: true });
        await expect.poll(waiting, { timeout: 10_000 }).toBe(1);
        await backup.query('COMMIT');
        const { purgeAt } = await request;
        const row = (
          await admin.query<{ deletion_requested_at: Date; purge_at: Date }>(
            'SELECT deletion_requested_at, purge_at FROM users WHERE id = $1',
            [id],
          )
        ).rows.at(0);
        expect(row?.deletion_requested_at.getTime()).toBeGreaterThan(run?.getTime() ?? Infinity);
        // `--now`: due at the request's own time, which the answer says.
        expect(row?.purge_at).toEqual(row?.deletion_requested_at);
        expect(purgeAt).toEqual(row?.purge_at);
      } finally {
        await backup.end();
      }
    });
  });
});
