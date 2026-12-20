import { setTimeout as delay } from 'node:timers/promises';

import { Client } from 'pg';

import { JobQueue } from '../../platform/jobs/job-queue';
import { auditLog } from '../../testing/audit-log';
import { runningDatabase, storedTarget } from '../../testing/backed-up-database';
import { backupRow, databaseRow, insertRow, restoreRow } from '../../testing/database-rows';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { type TenantActor, tenantHttpFixture } from '../../testing/tenant-http';
import { ApiTokenCommands } from '../identity/application/api-token-commands';

import { BackupSchedules } from './application/backup-schedules';
import { BACKUP_STORAGE } from './application/ports';
import { BackupScheduleWorker } from './infrastructure/backup-schedule-worker';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

interface Schedule {
  readonly cron: string;
  readonly keep: number;
  readonly retention: string | null;
  readonly nextRunAt: string;
  readonly skipped: { readonly reason: string; readonly message: string } | null;
}
interface Shown {
  readonly level: string;
  readonly schedule: Schedule | null;
}

/** When a database is backed up (ADR 0038, M5.2e), with PostgreSQL, pg-boss and the runtime role. */
describe('the schedules of backups with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let databaseId: string;
  let database: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: BACKUP_STORAGE, value: new MemoryBackupStorage() },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    databaseId = await runningDatabase(fixture, admin);
    database = `${fixture.environment}/databases/${databaseId}`;
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
    await admin.query('DELETE FROM backups');
    await admin.query("UPDATE databases SET state = 'running'");
    await admin.query("UPDATE nodes SET status = 'ready', last_heartbeat_at = now()");
  });

  const post = (path: string, body: object = {}) =>
    fixture.post(`${database}/backup-schedule${path}`, 'owner', body);
  const set = (cron: string, keep?: number) => post('', { cron, ...(keep ? { keep } : {}) });
  const shown = async () =>
    ((await fixture.get(database).expect(200)).body as { backup: Shown }).backup;
  const stored = async () =>
    (
      await admin.query<{ id: string; last_run_at: Date | null }>(
        'SELECT id, last_run_at FROM backup_schedules',
      )
    ).rows[0];
  const backups = async () =>
    (
      await admin.query<{ state: string; scheduled: boolean }>(
        'SELECT state, scheduled FROM backups ORDER BY created_at',
      )
    ).rows;
  /** One due time, at that moment. */
  const run = async (now = new Date(), waited = 0) =>
    fixture.app.get(BackupSchedules).run(fixture.organizationId, (await stored()).id, waited, now);
  const kept = async () =>
    (
      await admin.query<{ key: string; cron: string; timezone: string }>(
        "SELECT key, cron, timezone FROM shipkeep_jobs.schedule WHERE name = 'backup-schedule'",
      )
    ).rows;
  const events = async (action: string) =>
    (await auditLog().findMany({ where: { action }, orderBy: { id: 'asc' } })).map(
      ({ actorId, metadata }) => ({ actorId, ...(metadata as object) }),
    );
  it('is refused without a target, and for a time that makes no sense', async () => {
    const refused = await set('0 3 * * *').expect(409);
    expect(refused.body).toMatchObject({ code: 'backup_target_missing' });
    await storedTarget(fixture);
    for (const body of [
      {},
      { cron: '* * * * *' },
      { cron: '@daily' },
      { cron: '0 3 30 2 *' },
      { cron: 'x'.repeat(129) },
      { cron: '0 3 * * *', keep: 0 },
      { cron: '0 3 * * *', keep: 366 },
      { cron: '0 3 * * *', keep: '7' },
      { cron: '0 3 * * *', timezone: 'Europe/Paris' },
    ])
      await post('', body).expect(400);
    expect(await stored()).toBeUndefined();
    expect(await kept()).toEqual([]);
    expect(await shown()).toMatchObject({ level: 'never', schedule: null });
  });

  it('is set, changed and removed, with the row that pg-boss runs', async () => {
    await set(' 0  3 * * *').expect(204);
    const { id } = await stored();
    expect(await kept()).toEqual([{ key: id, cron: '0 3 * * *', timezone: 'UTC' }]);
    const { level, schedule } = await shown();
    expect(level).toBe('never');
    expect(schedule).toMatchObject({
      cron: '0 3 * * *',
      keep: 14,
      retention: 'shipkeep',
      skipped: null,
    });
    expect(schedule?.nextRunAt).toMatch(/T03:00:00\.000Z$/);
    // The same again changes nothing, and is not audited twice.
    await set('0 3 * * *', 14).expect(204);
    await set('30 4 * * MON', 7).expect(204);
    expect((await stored()).id).toBe(id);
    expect(await kept()).toEqual([{ key: id, cron: '30 4 * * MON', timezone: 'UTC' }]);
    expect(await shown()).toMatchObject({ schedule: { cron: '30 4 * * MON', keep: 7 } });
    const owner = fixture.actors.owner.id;
    expect(await events('database.backup_schedule_set')).toMatchObject([
      { actorId: owner, name: 'orders-db', cron: '0 3 * * *', keep: 14 },
      {
        actorId: owner,
        cron: '30 4 * * MON',
        keep: 7,
        previousCron: '0 3 * * *',
        previousKeep: 14,
      },
    ]);
    await post('/remove').expect(204);
    expect(await stored()).toBeUndefined();
    expect(await kept()).toEqual([]);
    expect(await events('database.backup_schedule_removed')).toHaveLength(1);
    await post('/remove').expect(404);
  });

  it('follows the rule of a deployment: developers on unprotected environments only', async () => {
    const ask = (actor: 'environmentDeveloper' | 'environmentViewer' | 'outsider', path = '') =>
      fixture.post(`${database}/backup-schedule${path}`, actor, path ? {} : { cron: '0 3 * * *' });
    for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const) {
      await ask(actor).expect(404);
      await ask(actor, '/remove').expect(404);
    }
    await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: 'production', protected: false })
      .expect(200);
    await ask('environmentViewer').expect(404);
    await ask('environmentDeveloper').expect(204);
    expect(await stored()).toBeDefined();
  });

  it('is changed and removed only by who may delete the database, once there is one', async () => {
    const before = await stored();
    const audited = async () =>
      auditLog().count({ where: { action: { startsWith: 'database.backup_schedule_' } } });
    const count = await audited();
    const ask = async (actor: TenantActor, path: string, body: object) => {
      await fixture.prisma.identityThrottle.deleteMany();
      return fixture.post(`${database}/backup-schedule${path}`, actor, body);
    };
    const same = { cron: '0 3 * * *', keep: 14 };
    // What would have retention remove the good backups of a database just emptied.
    const changes: readonly (readonly [string, object])[] = [
      ['', { ...same, keep: 1 }],
      ['', { ...same, cron: '*/15 * * * *' }],
      ['/remove', {}],
    ];
    for (const actor of ['projectDeveloper', 'environmentDeveloper'] as const) {
      for (const [path, body] of changes) {
        const refused = await ask(actor, path, body);
        expect(refused.status, `${actor} ${path}`).toBe(403);
        expect(refused.body).toMatchObject({
          code: 'backup_schedule_protected',
          detail: expect.stringMatching(/Only an administrator of the environment/) as string,
        });
      }
      // The same again changes nothing.
      expect((await ask(actor, '', same)).status).toBe(204);
    }
    for (const actor of [
      'member',
      'projectViewer',
      'environmentViewer',
      'restrictedAdmin',
      'outsider',
    ] as const)
      for (const [path, body] of changes) {
        // Those who may not deploy learn nothing of it.
        expect((await ask(actor, path, body)).status, `${actor} ${path}`).toBe(404);
      }
    expect(await stored()).toEqual(before);
    expect(await shown()).toMatchObject({ schedule: same });
    expect(await audited()).toBe(count);
    for (const [index, actor] of (
      ['owner', 'admin', 'projectAdmin', 'environmentAdmin'] as const
    ).entries())
      expect((await ask(actor, '', { ...same, keep: 20 + index })).status, actor).toBe(204);
    expect((await ask('environmentAdmin', '/remove', {})).status).toBe(204);
    expect(await stored()).toBeUndefined();
    expect((await ask('environmentDeveloper', '', same)).status).toBe(204);
  });

  it('is not changed by a token that may only deploy, whoever it belongs to', async () => {
    const credential = async (...permissions: ('deploy.run' | 'database.delete')[]) => {
      const { organizationId, projectId, environmentId } = fixture;
      const scopes = permissions.map((permission) => ({
        permission,
        organizationId,
        projectId,
        environmentId,
      }));
      const expiresAt = new Date(Date.now() + HOUR);
      const { token } = await fixture.app
        .get(ApiTokenCommands)
        .create(fixture.owner, { name: 'Deploys', expiresAt, scopes }, fixture.password, {});
      return (path: string, body: object) =>
        fixture
          .http()
          .post(`${database}/backup-schedule${path}`)
          .set('Authorization', `Bearer ${token.expose()}`)
          .send(body);
    };
    const ask = await credential('deploy.run');
    await ask('', { cron: '0 3 * * *' }).expect(204);
    for (const [path, body] of [
      ['', { cron: '0 3 * * *', keep: 1 }],
      ['/remove', {}],
    ] as const)
      expect((await ask(path, body).expect(403)).body).toMatchObject({
        code: 'backup_schedule_protected',
      });
    expect(await shown()).toMatchObject({ schedule: { keep: 14 } });
    // It sets the first one, as it deploys.
    await post('/remove').expect(204);
    await ask('', { cron: '0 3 * * *', keep: 7 }).expect(204);
    expect(await shown()).toMatchObject({ schedule: { keep: 7 } });
    const both = await credential('deploy.run', 'database.delete');
    await both('', { cron: '0 3 * * *', keep: 14 }).expect(204);
    expect(await shown()).toMatchObject({ schedule: { keep: 14 } });
  });

  it('makes one backup for each due time, by the system', async () => {
    const now = new Date();
    expect(await run(now)).toBe('done');
    // The same due time sent twice, and what was missed beside what is due now.
    expect(await run(new Date(+now + 2_000))).toBe('done');
    expect(await backups()).toEqual([{ state: 'starting', scheduled: true }]);
    const [event] = await events('database.backup_requested');
    expect(event).toMatchObject({ actorId: null, scheduleId: (await stored()).id });
    expect(await events('database.backup_skipped')).toEqual([]);
  });

  it('skips a due time that comes while the last backup is under way, and says so', async () => {
    const start = Date.now() + HOUR;
    await run(new Date(start));
    expect(await run(new Date(start + HOUR))).toBe('done');
    expect(await backups()).toHaveLength(1);
    expect(await shown()).toMatchObject({
      schedule: {
        skipped: { reason: 'backup_running', message: 'The previous backup was still under way.' },
      },
    });
    const skipped = await events('database.backup_skipped');
    expect(skipped).toMatchObject([{ actorId: null, name: 'orders-db', reason: 'backup_running' }]);
    await admin.query(
      "UPDATE backups SET state = 'failed', failure = 'dump_failed', ended_at = now()",
    );
    await run(new Date(start + 2 * HOUR));
    expect(await backups()).toHaveLength(2);
    expect((await shown()).schedule?.skipped).toBeNull();
  });

  it('waits for a database that is changing, and skips one that does not run', async () => {
    const start = Date.now() + 10 * HOUR;
    await admin.query("UPDATE databases SET state = 'restarting'");
    expect(await run(new Date(start))).toBe('again');
    expect(await run(new Date(start + 29 * MINUTE), 29)).toBe('again');
    expect(await run(new Date(start + 30 * MINUTE), 30)).toBe('done');
    expect((await shown()).schedule?.skipped).toMatchObject({ reason: 'database_not_running' });
    for (const [index, [change, reason]] of (
      [
        ["UPDATE databases SET state = 'stopped'", 'database_not_running'],
        ["UPDATE nodes SET status = 'removed'", 'database_server_removed'],
      ] as const
    ).entries()) {
      await admin.query(change);
      expect(await run(new Date(start + (index + 2) * HOUR))).toBe('done');
      expect((await shown()).schedule?.skipped).toMatchObject({ reason });
    }
    expect(await backups()).toEqual([]);
    // A restore in place stops the database at its end: it is waited for too.
    await admin.query("UPDATE nodes SET status = 'ready'");
    await admin.query("UPDATE databases SET state = 'running'");
    const row = databaseRow(fixture, { id: databaseId });
    const good = backupRow(row);
    await insertRow(admin, 'backups', good);
    await insertRow(admin, 'restores', restoreRow(good, row, { in_place: true }));
    expect(await run(new Date(start + 4 * HOUR))).toBe('again');
    expect(await run(new Date(start + 4 * HOUR + 30 * MINUTE), 30)).toBe('done');
    expect((await shown()).schedule?.skipped).toMatchObject({ reason: 'database_restoring' });
    await admin.query('DELETE FROM restores');
    await admin.query('DELETE FROM backups');
    // A rotation stops nothing.
    await admin.query("UPDATE nodes SET status = 'ready'");
    await admin.query("UPDATE databases SET state = 'rotating'");
    await run(new Date(start + 5 * HOUR));
    expect(await backups()).toHaveLength(1);
  });

  it('makes a backup for a server that is away, which then fails in sight', async () => {
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() - interval '2 days'");
    await run(new Date(Date.now() + 20 * HOUR));
    expect(await backups()).toEqual([{ state: 'starting', scheduled: true }]);
  });

  it('goes on while the organization is suspended', async () => {
    await admin.query(
      "UPDATE organizations SET suspension_reason = 'abuse', suspended_at = now() WHERE id = $1",
      [fixture.organizationId],
    );
    try {
      await run(new Date(Date.now() + 30 * HOUR));
    } finally {
      await admin.query('UPDATE organizations SET suspension_reason = NULL, suspended_at = NULL');
    }
    expect(await backups()).toHaveLength(1);
  });

  it('does not wait for a time that a wrong clock wrote', async () => {
    await admin.query("UPDATE backup_schedules SET last_run_at = now() + interval '3 years'");
    const now = new Date();
    await run(now);
    expect(await backups()).toHaveLength(1);
    expect((await stored()).last_run_at).toEqual(now);
  });

  it('is late once two due times passed without a good backup', async () => {
    await set('0 * * * *').expect(204);
    expect((await shown()).level).toBe('never');
    await admin.query("UPDATE backup_schedules SET set_at = now() - interval '2 hours 1 minute'");
    expect((await shown()).level).toBe('late');
    await run(new Date(Date.now() + 40 * HOUR));
    await admin.query(
      `UPDATE backups SET state = 'succeeded', upload_id = 'u', size_bytes = 1, parts = 1,
         sha256 = repeat('a', 64), ended_at = now() - interval '2 minutes'`,
    );
    expect((await shown()).level).toBe('current');
  });

  it('keeps the last target while there is a schedule', async () => {
    const { rows } = await admin.query<{ id: string }>('SELECT id FROM backup_targets');
    const remove = async () => {
      await fixture.prisma.identityThrottle.deleteMany();
      const issued = await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'backup_target.delete',
          target: rows[0].id,
          name: 'backups-par',
        })
        .expect(201);
      const { token: confirmation } = issued.body as { token: string };
      const path = `${fixture.root}/backup-targets/${rows[0].id}/remove`;
      return fixture.post(path, 'owner', { confirmation });
    };
    expect((await remove()).body).toMatchObject({ code: 'backup_target_scheduled' });
    // Gone all the same, by hand: each run says why there is no backup.
    await admin.query('BEGIN');
    await admin.query('DELETE FROM backup_targets');
    await admin.query('COMMIT');
    await run(new Date(Date.now() + 50 * HOUR));
    expect(await shown()).toMatchObject({
      schedule: { retention: null, skipped: { reason: 'backup_target_missing' } },
    });
    await storedTarget(fixture);
  });

  it('makes one backup of all it missed, once the control plane is back', async () => {
    await set('0 * * * *').expect(204);
    await admin.query('UPDATE backup_schedules SET last_run_at = NULL');
    const skipped = (await events('database.backup_skipped')).length;
    const jobs = fixture.app.get(JobQueue);
    await jobs.stop({ graceful: false });
    // It stopped five hours ago, and the schedule was there long before.
    await admin.query("UPDATE shipkeep_jobs.version SET cron_on = now() - interval '5 hours'");
    await admin.query(
      "UPDATE shipkeep_jobs.schedule SET created_on = now() - interval '9 days' WHERE name = 'backup-schedule'",
    );
    await jobs.start();
    await fixture.app.get(BackupScheduleWorker).start();
    for (let attempt = 0; attempt < 60 && (await backups()).length === 0; attempt++)
      await delay(500);
    expect(await backups()).toEqual([{ state: 'starting', scheduled: true }]);
    // Nothing else comes for the four other hours.
    await delay(5_000);
    expect(await backups()).toHaveLength(1);
    expect(await events('database.backup_skipped')).toHaveLength(skipped);
    const { rows } = await admin.query<{ state: string }>(
      "SELECT state FROM shipkeep_jobs.job WHERE name = 'backup-schedule'",
    );
    // Two when the test runs as an hour begins: what was missed, and what is due.
    expect([1, 2]).toContain(rows.length);
    expect(rows.every(({ state }) => state === 'completed')).toBe(true);
  }, 60_000);

  it('goes with its database, and pg-boss forgets it at the next due time', async () => {
    const { id } = await stored();
    await admin.query('DELETE FROM backup_schedules');
    expect(await kept()).toHaveLength(1);
    await fixture.app
      .get(BackupScheduleWorker)
      .handle({ organizationId: fixture.organizationId, scheduleId: id });
    expect(await kept()).toEqual([]);
    for (const data of [null, 'x', {}, { organizationId: 'x', scheduleId: id }])
      await fixture.app.get(BackupScheduleWorker).handle(data);
  });
});
