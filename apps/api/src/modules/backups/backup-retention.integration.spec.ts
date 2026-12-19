import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { runningDatabase, storedTarget } from '../../testing/backed-up-database';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';
import type { TenantActor } from '../../testing/tenant-personas';
import { ExternalOperations } from '../operations/application/external-operations';

import { BackupRuns } from './application/backup-runs';
import { BACKUP_STORAGE, BACKUP_STORE, type BackupStore } from './application/ports';

const DAY = 86_400_000;

interface Listed {
  readonly id: string;
  readonly state: string;
  readonly scheduled: boolean;
  readonly databaseId: string | null;
  readonly destination: { readonly objectKey: string; readonly retention: string | null };
}

/**
 * Which backups are kept, and how one goes (ADR 0038, M5.2e), with PostgreSQL and the runtime role:
 * the last step of a backup is played here, up to what it removes.
 */
describe('the retention and the removal of backups with PostgreSQL', () => {
  const storage = new MemoryBackupStorage();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let databaseId: string;
  let database: string;
  let targetId: string;
  let bucketTargetId: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: BACKUP_STORAGE, value: storage }]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    databaseId = await runningDatabase(fixture, admin);
    database = `${fixture.environment}/databases/${databaseId}`;
    targetId = await storedTarget(fixture);
    bucketTargetId = await storedTarget(fixture, {
      name: 'locked-bucket',
      retention: 'bucket',
      isDefault: false,
    });
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
    await admin.query('DELETE FROM backups');
    await admin.query('DELETE FROM backup_schedules');
    storage.archives.clear();
    storage.around = () => undefined;
    number = 0;
  });

  let number = 0;
  const set = (keep: number) =>
    fixture.post(`${database}/backup-schedule`, 'owner', { cron: '0 3 * * *', keep }).expect(204);
  const scheduleId = async () =>
    (await admin.query<{ id: string }>('SELECT id FROM backup_schedules')).rows.at(0)?.id ?? null;
  const listed = async (path = `${database}/backups`) =>
    ((await fixture.get(path).expect(200)).body as { items: Listed[] }).items;
  const archives = () => [...storage.archives.keys()].map((key) => Number(key.split('-').at(-1)));
  const events = async () =>
    (
      await auditLog().findMany({
        where: { action: 'database.backup_deleted' },
        orderBy: { id: 'asc' },
      })
    ).map(({ actorId, metadata }) => ({ actorId, ...(metadata as object) }));

  /**
   * Ends a backup as its run does: a good one is put together in the bucket, then counted. Archives
   * are numbered from 1.
   */
  async function made(
    change: {
      readonly scheduled?: boolean;
      readonly failed?: boolean;
      readonly to?: string;
      readonly at?: Date;
    } = {},
  ): Promise<string> {
    const { scheduled = true, failed = false, to = targetId, at = new Date() } = change;
    const id = uuidv7();
    const operationId = uuidv7();
    const key = `shipkeep/orders-db-${String(++number)}`;
    if (!failed) storage.archives.set(key, 5);
    const schedule = scheduled ? await scheduleId() : null;
    await admin.query(
      `INSERT INTO external_operations (id, organization_id, kind, intent, state, result,
         created_at, updated_at, ended_at)
       VALUES ($1, $2, 'backup_upload_completion', $3, 'completed', $4, $5, $5, $5)`,
      [
        operationId,
        fixture.organizationId,
        {
          backupId: id,
          targetId: to,
          objectKey: key,
          uploadId: 'u',
          parts: 1,
          partSizeBytes: 16 * 2 ** 20,
          sizeBytes: 5,
        },
        failed ? { failure: 'storage_refused' } : { completed: true },
        at,
      ],
    );
    await admin.query(
      `INSERT INTO backups (id, organization_id, project_id, environment_id, subject, database_id,
         database_name, engine, major, cpu_millis, memory_bytes, disk_bytes, target_id, endpoint, bucket, object_key, state, attempt,
         operation_id, upload_id, secret_enc, part_size_bytes, size_bytes, sha256, parts,
         created_at, updated_at, scheduled, schedule_id)
       VALUES ($1, $2, $3, $4, 'database', $5, 'orders-db', 'postgresql', '18', 1000, 1073741824, 10737418240, $6, 'https://s3.example.com',
         'acme-backups', $7, 'completing', 1, $8, 'u', '\\x00', 16777216, 5, repeat('a', 64), 1,
         $9, $9, $10, $11)`,
      [
        id,
        fixture.organizationId,
        fixture.projectId,
        fixture.environmentId,
        databaseId,
        to,
        key,
        operationId,
        at,
        scheduled,
        schedule,
      ],
    );
    expect(
      await fixture.app.get(BackupRuns).run(fixture.organizationId, id, () => at),
    ).toBeUndefined();
    return id;
  }
  /** The runs that a removal wakes. */
  async function removals(): Promise<void> {
    const { rows } = await admin.query<{ id: string }>(
      'SELECT id FROM backups WHERE deleted_at IS NOT NULL ORDER BY ordinal',
    );
    for (const { id } of rows) await fixture.app.get(BackupRuns).run(fixture.organizationId, id);
  }

  it('keeps the latest good backups of the schedule, and removes the archives of the others', async () => {
    await set(2);
    const before = (await events()).length;
    const ids = [await made(), await made(), await made(), await made()];
    expect((await listed()).map(({ id }) => id)).toEqual([ids[3], ids[2]]);
    await removals();
    expect(archives()).toEqual([3, 4]);
    expect((await events()).slice(before)).toMatchObject([
      { actorId: null, backupId: ids[0], reason: 'retention', keep: 2, archive: 'removing' },
      { actorId: null, backupId: ids[1], reason: 'retention' },
    ]);
    const removed = await auditLog().findMany({ where: { action: 'backup.upload_removed' } });
    expect(removed.map(({ targetId: id }) => id)).toEqual(expect.arrayContaining(ids.slice(0, 2)));
    // The removed one is not read either.
    await fixture.get(`${database}/backups/${ids[0]}`).expect(404);
  });

  it('never removes the last good one, whatever failed since, nor one a person asked for', async () => {
    await set(1);
    const byHand = await made({ scheduled: false });
    const good = await made();
    for (let failure = 0; failure < 5; failure++) await made({ failed: true });
    await removals();
    expect(archives()).toEqual([1, 2]);
    const left = (await listed()).filter(({ state }) => state === 'succeeded');
    expect(left.map(({ id, scheduled }) => [id, scheduled])).toEqual([
      [good, true],
      [byHand, false],
    ]);
    const next = await made();
    await removals();
    expect((await listed()).filter(({ state }) => state === 'succeeded')).toMatchObject([
      { id: next },
      { id: byHand },
    ]);
  });

  it('counts in the order they were made, through a clock set forward and back', async () => {
    await set(2);
    const now = Date.now();
    await made({ at: new Date(now + 400 * DAY) });
    await made({ at: new Date(now + 401 * DAY) });
    // The clock is corrected: what is made now is older by its date, and the latest all the same.
    await made({ at: new Date(now) });
    await removals();
    expect(archives()).toEqual([2, 3]);
    await made({ at: new Date(now + DAY) });
    await removals();
    expect(archives()).toEqual([3, 4]);
    const { backup } = (await fixture.get(database).expect(200)).body as {
      backup: { lastSucceededAt: string };
    };
    expect(backup.lastSucceededAt).toBe(new Date(now + DAY).toISOString());
  });

  it('removes nothing when the schedule changes, until another one succeeds', async () => {
    await set(5);
    for (let count = 0; count < 5; count++) await made();
    await set(1);
    await made({ failed: true });
    await removals();
    expect(archives()).toEqual([1, 2, 3, 4, 5]);
    await made();
    await removals();
    expect(archives()).toEqual([7]);
  });

  it('counts for a new schedule none of the one that was removed', async () => {
    await set(2);
    await made();
    await made();
    await fixture.post(`${database}/backup-schedule/remove`, 'owner', {}).expect(204);
    await set(1);
    await made();
    await made();
    await removals();
    expect(archives()).toEqual([1, 2, 4]);
    // They still say that a schedule made them.
    expect((await listed()).every(({ scheduled }) => scheduled)).toBe(true);
  });

  it('removes nothing from a bucket that removes old backups itself, and says so', async () => {
    await set(1);
    for (let count = 0; count < 3; count++) await made({ to: bucketTargetId });
    await made();
    await made();
    await removals();
    expect(archives()).toEqual([1, 2, 3, 5]);
    expect((await listed()).map(({ destination }) => destination.retention)).toEqual([
      'shipkeep',
      'bucket',
      'bucket',
      'bucket',
    ]);
  });

  it('goes on removing an archive until the storage lets it', async () => {
    await set(1);
    await made();
    storage.fail('storage_unreachable', 'uploads');
    await made();
    await removals();
    expect(archives()).toEqual([1, 2]);
    expect(await listed()).toHaveLength(1);
    storage.around = () => undefined;
    const later = () => new Date(Date.now() + 3_600_000);
    await fixture.app.get(ExternalOperations).sweep(fixture.organizationId, later);
    expect(archives()).toEqual([2]);
  });

  describe('when a person removes one', () => {
    const backups = () => `${fixture.environment}/backups`;
    async function confirm(id: string, name = 'orders-db', actor: TenantActor = 'owner') {
      await fixture.prisma.identityThrottle.deleteMany();
      return fixture.post(`${fixture.root}/confirmations`, actor, {
        action: 'backup.delete',
        target: id,
        name,
      });
    }
    const token = async (id: string) => {
      const { status, body } = await confirm(id);
      expect(status).toBe(201);
      return (body as { token: string }).token;
    };
    const remove = (id: string, confirmation: string, actor: TenantActor = 'owner') =>
      fixture.post(`${backups()}/${id}/remove`, actor, { confirmation });

    it('takes the typed name of its database, once, and for that backup alone', async () => {
      const id = await made({ scheduled: false });
      const other = await made({ scheduled: false });
      expect((await confirm(id, 'orders')).body).toMatchObject({
        code: 'confirmation_name_mismatch',
      });
      const confirmation = await token(id);
      expect((await remove(other, confirmation).expect(400)).body).toMatchObject({
        code: 'confirmation_rejected',
      });
      await remove(id, 'x').expect(400);
      expect(await listed()).toHaveLength(2);
      const before = (await events()).length;
      await remove(id, confirmation).expect(204);
      await remove(id, confirmation).expect(404);
      await removals();
      expect(archives()).toEqual([2]);
      expect((await listed()).map((backup) => backup.id)).toEqual([other]);
      expect((await events()).slice(before)).toMatchObject([
        {
          actorId: fixture.actors.owner.id,
          backupId: id,
          reason: 'requested',
          archive: 'removing',
        },
      ]);
      // The last good one may go too, when it is a person who decides.
      await remove(other, await token(other)).expect(204);
      const { backup } = (await fixture.get(database).expect(200)).body as { backup: object };
      expect(backup).toMatchObject({ lastSucceededAt: null, level: 'never' });
    });

    it('waits for the end of one under way, and forgets one that failed', async () => {
      const id = await made({ failed: true });
      await remove(id, await token(id)).expect(204);
      expect(await listed()).toEqual([]);
      expect((await events()).at(-1)).toMatchObject({ archive: 'none' });
      const running = (
        (await fixture.post(`${database}/backups`, 'owner', {}).expect(201)).body as Listed
      ).id;
      expect((await remove(running, await token(running)).expect(409)).body).toMatchObject({
        code: 'backup_running',
      });
    });

    it('leaves the archive where Shipkeep removes none', async () => {
      const locked = await made({ scheduled: false, to: bucketTargetId });
      const orphan = await made({ scheduled: false });
      await admin.query('UPDATE backups SET target_id = NULL WHERE id = $1', [orphan]);
      expect((await listed(backups())).map(({ destination }) => destination.retention)).toEqual([
        null,
        'bucket',
      ]);
      for (const id of [locked, orphan]) {
        await remove(id, await token(id)).expect(204);
        expect((await events()).at(-1)).toMatchObject({ backupId: id, archive: 'left' });
      }
      await removals();
      expect(archives()).toEqual([1, 2]);
      expect(await listed(backups())).toEqual([]);
    });

    it('is for whoever may delete a database, in its own environment', async () => {
      const id = await made({ scheduled: false });
      const confirmation = await token(id);
      for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const) {
        expect((await confirm(id, 'orders-db', actor)).status, actor).toBe(404);
        await remove(id, confirmation, actor).expect(404);
      }
      await fixture.get(backups(), 'environmentViewer').expect(200);
      await fixture.get(backups(), 'outsider').expect(404);
      const other = await fixture
        .post(`${fixture.project}/environments`, 'owner', { name: 'staging' })
        .expect(201);
      const elsewhere = `${fixture.project}/environments/${(other.body as Listed).id}/backups`;
      expect(await listed(elsewhere)).toEqual([]);
      await fixture.post(`${elsewhere}/${id}/remove`, 'owner', { confirmation }).expect(404);
      expect(await listed()).toHaveLength(1);
    });

    it('reaches those of a database that was deleted', async () => {
      const id = await made({ scheduled: false });
      await admin.query('UPDATE backups SET database_id = NULL');
      expect(await listed()).toEqual([]);
      expect(await listed(backups())).toMatchObject([{ id, databaseId: null }]);
      await remove(id, await token(id)).expect(204);
      await removals();
      expect(archives()).toEqual([]);
    });
  });

  it('keeps each schedule to its organization', async () => {
    await set(1);
    await made();
    await made();
    const id = (await scheduleId()) ?? '';
    const beyond = (organizationId: string) =>
      fixture.database.runTenant(organizationId, () =>
        fixture.app.get<BackupStore>(BACKUP_STORE).beyond(id, 1, 10),
      );
    await admin.query('UPDATE backups SET deleted_at = NULL');
    expect(await beyond(fixture.organizationId)).toHaveLength(1);
    expect(await beyond(fixture.foreignId)).toEqual([]);
  });
});
