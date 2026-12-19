import { create } from '@bufbuild/protobuf';
import { Secret, SYSTEM_ACTOR } from '@shipkeep/domain';
import { ActionUpdateSchema, OperationState, RestoreDatabaseSchema } from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { runningDatabase, storedTarget } from '../../testing/backed-up-database';
import { databaseRow, type DatabaseRow, insertRow, restoreRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';
import { TransferSigning } from '../fleet/application/transfer-signing';

import { BackupRemovals } from './application/backup-removals';
import { BackupRestores } from './application/backup-restores';
import { BACKUP_STORAGE, BACKUP_STORE, type BackupStore } from './application/ports';
import { type Backup, type DatabaseBackup, ofDatabase } from './domain/backup';

const MiB = 2 ** 20;
const IDENTITY = 'AGE-SECRET-KEY-PQ-1FAKE';

/**
 * How a backup is read back (ADR 0038, section 7) with PostgreSQL and the restricted runtime role:
 * what its server is given, what it may read, and what nothing removes meanwhile.
 */
describe('the backup that a restore reads', () => {
  const storage = new MemoryBackupStorage();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let database: DatabaseRow;
  let targetId: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: BACKUP_STORAGE, value: storage }]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const id = await runningDatabase(fixture, admin);
    database = databaseRow(fixture, { id, name: 'orders-db' });
    nodeId = (await admin.query<{ id: string }>('SELECT id FROM nodes')).rows[0].id;
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    for (const table of ['restores', 'backups', 'backup_schedules', 'backup_targets'])
      await admin.query(`DELETE FROM ${table}`);
    await fixture.prisma.identityThrottle.deleteMany();
    targetId = await storedTarget(fixture);
  });

  const tenant = <T>(work: () => Promise<T>) =>
    fixture.database.runTenant(fixture.organizationId, work);
  const restores = () => fixture.app.get(BackupRestores);
  const from = () => ({
    organizationId: fixture.organizationId,
    projectId: fixture.projectId,
    environmentId: fixture.environmentId,
  });
  const code = (work: Promise<unknown>) =>
    work.then(
      () => 'accepted',
      (error: unknown) => (error as { code: string }).code,
    );

  /** A good backup of 33 MiB, in three parts. Returns it with its first line's random bytes. */
  async function backedUp(changes: Partial<DatabaseBackup> = {}): Promise<Backup> {
    const now = new Date();
    const backup: DatabaseBackup = {
      ...from(),
      id: uuidv7(),
      ...ofDatabase({
        databaseId: database.id,
        databaseName: 'orders-db',
        engine: 'postgresql',
        major: '18',
        cpuMillis: 1000,
        memoryBytes: 2 ** 30,
      }),
      diskBytes: 10 * 2 ** 30,
      targetId,
      endpoint: 'https://s3.example.com',
      bucket: 'acme-backups',
      objectKey: 'shipkeep/databases/orders-db/archive.dump.age',
      state: 'succeeded',
      failure: null,
      attempt: 1,
      cancelledAt: null,
      retryAt: null,
      operationId: null,
      actionId: null,
      uploadId: 'upload-1',
      partSizeBytes: 16 * MiB,
      sizeBytes: 33 * MiB,
      sha256: 'b'.repeat(64),
      parts: 3,
      tables: 12,
      createdAt: now,
      updatedAt: now,
      endedAt: now,
      scheduled: false,
      scheduleId: null,
      deletedAt: null,
      ...changes,
    };
    const secret = new Secret('c'.repeat(64));
    await tenant(() => fixture.app.get<BackupStore>(BACKUP_STORE).insert(backup, secret));
    return backup;
  }
  const restoring = async (backup: Backup, overrides: Readonly<Record<string, unknown>> = {}) => {
    const row = restoreRow({ ...database, id: backup.id }, database, overrides);
    await insertRow(admin, 'restores', row);
    return row.id;
  };
  const ended = () =>
    admin.query("UPDATE restores SET state = 'succeeded', ended_at = now() WHERE ended_at IS NULL");

  it('gives its server the key of its target and what the archive must be, nothing in clear', async () => {
    const backup = await backedUp();
    const archive = await tenant(() => restores().archive(fixture.organizationId, backup.id));
    expect(archive).toEqual({
      s3Target: {
        endpointHost: 's3.example.com',
        objectKey: backup.objectKey,
        identity: IDENTITY,
        firstLine: `shipkeep-backup 1 ${backup.id} postgresql-18 ${'c'.repeat(64)}`,
        partSizeBytes: BigInt(16 * MiB),
      },
      expectedSizeBytes: BigInt(33 * MiB),
      expectedSha256: 'b'.repeat(64),
    });
  });

  it('signs the ranges of that archive for the server that restores it, while it does', async () => {
    const backup = await backedUp();
    const other = await enrollTestNode(fixture, { name: 'other', facts: {} });
    const actions = fixture.app.get(AgentActions);
    const identity = (node: string) => ({
      organizationId: fixture.organizationId,
      nodeId: node,
      serial: '',
    });
    const { id: actionId } = await actions.enqueue({
      organizationId: fixture.organizationId,
      nodeId,
      idempotencyKey: 'rs:test:restore',
      action: {
        case: 'restoreDatabase',
        value: create(RestoreDatabaseSchema, { containerId: 'sk-orders-db', database: 'app' }),
      },
      deadline: new Date(Date.now() + 60_000),
      actor: SYSTEM_ACTOR,
      underway: true,
    });
    const ask = (firstPart: number, count: number, node = nodeId) =>
      fixture.app.get(TransferSigning).sign(identity(node), { actionId, firstPart, count });
    // An action that no restore asked for.
    expect(await ask(1, 1)).toBeUndefined();
    await restoring(backup, { action_id: actionId });
    const signed = await ask(2, 2);
    expect(signed?.parts.map(({ number, url }) => [number, url.expose()])).toEqual([
      [2, expect.stringContaining(`range=${String(16 * MiB)}-${String(32 * MiB - 1)}&`)],
      [3, expect.stringContaining(`range=${String(32 * MiB)}-${String(33 * MiB - 1)}&`)],
    ]);
    expect(signed?.parts[0].url.expose()).toContain(`/acme-backups/${backup.objectKey}?`);
    expect(await ask(3, 2)).toBeUndefined();
    expect(await ask(1, 1, other)).toBeUndefined();
    await ended();
    expect(await ask(1, 1)).toBeUndefined();
    await actions.record(
      identity(nodeId),
      create(ActionUpdateSchema, { actionId, state: OperationState.SUCCEEDED }),
    );
  });

  it('refuses what cannot be restored, with the reason', async () => {
    const restorable = (id: string, place = from()) =>
      code(tenant(() => restores().restorable(place, id, 'database')));
    const failed = { state: 'failed', failure: 'dump_failed' } as const;
    expect(await restorable((await backedUp(failed)).id)).toBe('backup_not_succeeded');
    expect(await restorable((await backedUp({ targetId: null })).id)).toBe('backup_target_removed');
    expect(await restorable((await backedUp({ deletedAt: new Date() })).id)).toBe(
      'backup_not_found',
    );
    expect(await restorable(uuidv7())).toBe('backup_not_found');
    const { id } = await backedUp();
    // The path of another environment does not reach it.
    expect(await restorable(id, { ...from(), environmentId: uuidv7() })).toBe('backup_not_found');
    // A target that is the default no longer still restores what it holds.
    await admin.query('UPDATE backup_targets SET is_default = false');
    expect(await restorable(id)).toBe('accepted');
    for (const column of ['credentials_enc', 'identity_enc']) {
      await admin.query(`UPDATE backup_targets SET ${column} = '\\x00'`);
      expect(await restorable(id), column).toBe('backup_target_unreadable');
    }
  });

  it('is out of reach of retention, of a person and of its target until the restore ends', async () => {
    await fixture
      .post(`${fixture.environment}/databases/${database.id}/backup-schedule`, 'owner', {
        cron: '0 3 * * *',
        keep: 1,
      })
      .expect(204);
    const scheduleId = (await admin.query<{ id: string }>('SELECT id FROM backup_schedules'))
      .rows[0].id;
    const [old] = [await backedUp({ scheduled: true, scheduleId })];
    await backedUp({ scheduled: true, scheduleId });
    const shown = async () =>
      (
        (await fixture.get(`${fixture.environment}/backups`).expect(200)).body as {
          items: unknown[];
        }
      ).items.length;
    const retain = () =>
      tenant(() => fixture.app.get(BackupRemovals).retain(scheduleId, new Date()));
    const confirmed = async (action: string, target: string, name: string) =>
      (
        (
          await fixture
            .post(`${fixture.root}/confirmations`, 'owner', { action, target, name })
            .expect(201)
        ).body as { token: string }
      ).token;
    const remove = async () =>
      fixture.post(`${fixture.environment}/backups/${old.id}/remove`, 'owner', {
        confirmation: await confirmed('backup.delete', old.id, 'orders-db'),
      });
    const removeTarget = async () =>
      fixture.post(`${fixture.root}/backup-targets/${targetId}/remove`, 'owner', {
        confirmation: await confirmed('backup_target.delete', targetId, 'backups-par'),
      });

    await restoring(old);
    await retain();
    expect(await shown()).toBe(2);
    const refused = await remove();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'backup_restoring' });
    const target = await removeTarget();
    expect(target.status).toBe(409);
    expect(target.body).toMatchObject({ code: 'backup_target_in_use' });

    await ended();
    await retain();
    expect(await shown()).toBe(1);
  });

  it('restores one volume of a database once at a time, and says how each ended', async () => {
    const backup = await backedUp();
    await restoring(backup);
    await expect(restoring(backup)).rejects.toMatchObject({ constraint: 'restores_underway_key' });
    await ended();
    const failed = {
      state: 'failed',
      failure: 'The backup was not restored.',
      ended_at: new Date(),
    };
    await restoring(backup, { ...failed, soiled: true });
    await expect(restoring(backup, { ...failed, failure: null })).rejects.toThrow(/failed_check/);
    await expect(restoring(backup, { state: 'switching' })).rejects.toThrow(/switching_check/);
    await expect(
      restoring(backup, { state: 'succeeded', ended_at: new Date(), soiled: true }),
    ).rejects.toThrow(/soiled_check/);
  });
});
