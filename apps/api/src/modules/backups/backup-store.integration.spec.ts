import { randomBytes } from 'node:crypto';

import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { databaseAllocationRow, databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { DATABASE_STORE, type DatabaseStore } from '../data/application/ports';

import {
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  type BackupStore,
  type BackupTargetStore,
} from './application/ports';
import { type Backup, BACKUP_STATES, type DatabaseBackup, ofDatabase } from './domain/backup';

const MiB = 2 ** 20;

/** The table of backups (ADR 0038, M5.2d): whose they are, and what holds while one is under way. */
describe('the store of backups with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let databaseId: string;
  let targetId: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-1', agent_version: 'dev' },
    });
    const database = databaseRow(fixture, { name: 'orders-db' });
    databaseId = database.id;
    await insertRow(admin, 'databases', database);
    await insertRow(admin, 'allocations', databaseAllocationRow(database, nodeId));
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, database_id, node_id,
         name, docker_name, size_bytes, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'data', 'sk-orders', 1, now(), now())`,
      [
        uuidv7(),
        fixture.organizationId,
        fixture.projectId,
        fixture.environmentId,
        databaseId,
        nodeId,
      ],
    );
    const { id } = await tenant(() =>
      fixture.app.get<BackupTargetStore>(BACKUP_TARGET_STORE).insert(
        fixture.organizationId,
        {
          name: 'backups-par',
          endpoint: 'https://s3.example.com',
          region: 'fr-par',
          bucket: 'acme-backups',
          prefix: 'shipkeep/',
          pathStyle: true,
          retention: 'shipkeep',
          isDefault: true,
        },
        {
          credentials: {
            accessKeyId: 'FAKEKEY',
            secretAccessKey: new Secret('sk_test_fake_backup_secret'),
          },
          keys: {
            recipient: `age1pq1${'q'.repeat(1952)}`,
            identity: new Secret('AGE-SECRET-KEY-PQ-1FAKE'),
          },
        },
        new Date(),
      ),
    );
    targetId = id;
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM backups');
    await admin.query("UPDATE databases SET state = 'running'");
    await fixture.prisma.identityThrottle.deleteMany();
  });

  const tenant = <T>(work: () => Promise<T>, organizationId = fixture.organizationId) =>
    fixture.database.runTenant(organizationId, work);
  const store = <T>(work: (store: BackupStore) => Promise<T>, organizationId?: string) =>
    tenant(() => work(fixture.app.get<BackupStore>(BACKUP_STORE)), organizationId);
  const path = () => ({
    organizationId: fixture.organizationId,
    projectId: fixture.projectId,
    environmentId: fixture.environmentId,
    databaseId,
  });

  /** Records a backup, asked `minutes` ago. */
  async function recorded(changes: Partial<DatabaseBackup> = {}, minutes = 0): Promise<Backup> {
    const at = new Date(Date.now() - minutes * 60_000);
    const backup: DatabaseBackup = {
      ...path(),
      id: uuidv7(),
      ...ofDatabase({
        databaseId: databaseId,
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
      state: 'starting',
      failure: null,
      attempt: 1,
      cancelledAt: null,
      retryAt: null,
      operationId: null,
      actionId: null,
      uploadId: null,
      partSizeBytes: 16 * MiB,
      sizeBytes: null,
      sha256: null,
      parts: null,
      tables: null,
      createdAt: at,
      updatedAt: at,
      endedAt: null,
      scheduled: false,
      scheduleId: null,
      deletedAt: null,
      ...changes,
    };
    const secret = new Secret(randomBytes(32).toString('hex'));
    await store((each) => each.insert(backup, secret));
    return backup;
  }
  const succeeded = (sizeBytes: number): Partial<DatabaseBackup> => ({
    state: 'succeeded',
    uploadId: 'upload-1',
    sizeBytes,
    sha256: 'a'.repeat(64),
    parts: 1,
    endedAt: new Date(),
  });

  it('reads back what it recorded, the latest first, and one at a time is under way', async () => {
    const large = 5_905_580_032;
    const first = await recorded(succeeded(large), 10);
    const failed = await recorded(
      { state: 'failed', failure: 'dump_failed', endedAt: new Date() },
      5,
    );
    expect(await store((each) => each.underway({ databaseId }))).toBe(false);
    const last = await recorded({ actionId: uuidv7(), uploadId: 'u2', state: 'copying' });
    expect(await store((each) => each.list(path(), 10))).toEqual([last, failed, first]);
    expect(await store((each) => each.list(path(), 1))).toEqual([last]);
    expect(await store((each) => each.find(path(), first.id))).toEqual(first);
    expect(await store((each) => each.lock(failed.id))).toEqual(failed);
    expect(await store((each) => each.underway({ databaseId }))).toBe(true);
    await expect(recorded()).rejects.toThrow();
    // The last archive, whatever failed since.
    expect(await store((each) => each.lastSize({ databaseId }))).toBe(large);
    expect(await store((each) => each.byAction(last.actionId ?? ''))).toEqual(last);
    const at = new Date();
    await store((each) =>
      each.change(last.id, { state: 'failed', failure: 'storage_full', endedAt: at }, at),
    );
    expect(await store((each) => each.byAction(last.actionId ?? ''))).toBeUndefined();
    expect(await store((each) => each.find(path(), last.id))).toEqual({
      ...last,
      state: 'failed',
      failure: 'storage_full',
      updatedAt: at,
      endedAt: at,
    });
  });

  it('holds the database while its server copies it, and its target until it ends', async () => {
    const databases = fixture.app.get<DatabaseStore>(DATABASE_STORE);
    const copying = () => tenant(() => databases.copying(databaseId));
    const database = `${fixture.environment}/databases/${databaseId}`;
    const remove = async () => {
      await fixture.prisma.identityThrottle.deleteMany();
      const issued = await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'backup_target.delete',
          target: targetId,
          name: 'backups-par',
        })
        .expect(201);
      const { token: confirmation } = issued.body as { token: string };
      return fixture.post(`${fixture.root}/backup-targets/${targetId}/remove`, 'owner', {
        confirmation,
      });
    };
    const { id } = await recorded();
    for (const state of BACKUP_STATES.slice(0, 2)) {
      await store((each) => each.change(id, { state }, new Date()));
      expect(await copying(), state).toBe(true);
      for (const operation of ['stop', 'restart', 'delete']) {
        // A deletion is refused before its confirmation is looked at.
        const body = operation === 'delete' ? { confirmation: 'not-read' } : {};
        const refused = await fixture.post(`${database}/${operation}`, 'owner', body).expect(409);
        expect(refused.body).toMatchObject({
          code: 'copy_running',
          detail: expect.stringMatching(
            /^A backup or a restore of this database is running/,
          ) as string,
        });
      }
    }
    expect((await remove()).body).toMatchObject({ code: 'backup_target_in_use' });
    // Waiting for its next attempt, it holds the target, and the database no more.
    await store((each) =>
      each.change(
        id,
        { state: 'waiting', failure: 'copy_interrupted', retryAt: new Date() },
        new Date(),
      ),
    );
    expect(await copying()).toBe(false);
    expect((await remove()).body).toMatchObject({ code: 'backup_target_in_use' });
    await fixture.post(`${database}/stop`, 'owner', {}).expect(200);
    await store((each) =>
      each.change(id, { state: 'failed', retryAt: null, endedAt: new Date() }, new Date()),
    );
    expect((await remove()).status).toBe(204);
    // Its archive is still found, with the recovery key alone.
    expect(await store((each) => each.find(path(), id))).toMatchObject({
      targetId: null,
      endpoint: 'https://s3.example.com',
      bucket: 'acme-backups',
      objectKey: 'shipkeep/databases/orders-db/archive.dump.age',
    });
    targetId = '';
  });

  it('tells the last good backup of each database, whatever failed since', async () => {
    const databases = fixture.app.get<DatabaseStore>(DATABASE_STORE);
    const never = uuidv7();
    const read = () => tenant(() => databases.backups([databaseId, never]));
    const tests = { last: null, lastPassedAt: null, failing: false };
    const nothing = { lastSucceededAt: null, underway: false, schedule: null, tests };
    expect([...(await read())]).toEqual([
      [databaseId, nothing],
      [never, nothing],
    ]);
    const start = Date.now();
    const at = (minutes: number) => new Date(start - minutes * 60_000);
    const ended = at(200);
    await recorded({ ...succeeded(5), targetId: null, endedAt: at(300) });
    await recorded({ ...succeeded(5), targetId: null, endedAt: ended });
    await admin.query(
      `INSERT INTO backups OVERRIDING USER VALUE SELECT (jsonb_populate_record(b, jsonb_build_object(
           'id', gen_random_uuid(), 'state', 'failed', 'failure', 'dump_failed',
           'ended_at', now() - n * interval '1 minute'))).*
       FROM backups b, generate_series(1, 150) n WHERE b.ended_at = $1`,
      [ended],
    );
    expect((await read()).get(databaseId)).toEqual({ ...nothing, lastSucceededAt: ended });
    const { id } = await recorded({ targetId: null });
    for (const state of BACKUP_STATES) {
      const over = ['succeeded', 'failed', 'cancelled'].includes(state);
      await store((each) =>
        each.change(
          id,
          {
            ...succeeded(5),
            state,
            failure: 'dump_failed',
            retryAt: state === 'waiting' ? new Date() : null,
            endedAt: over ? at(400) : null,
          },
          new Date(),
        ),
      );
      const { underway, lastSucceededAt } = (await read()).get(databaseId) ?? nothing;
      // The page and the refusal of a stop never disagree.
      expect(underway, state).toBe(await tenant(() => databases.copying(databaseId)));
      expect(underway, state).toBe(state === 'starting' || state === 'copying');
      // The last one made, also when a clock set back dates it before the others.
      expect(lastSucceededAt, state).toEqual(state === 'succeeded' ? at(400) : ended);
    }
    // Another organization learns nothing of it.
    const foreign = await tenant(() => databases.backups([databaseId]), fixture.foreignId);
    expect(foreign.get(databaseId)).toEqual(nothing);
    const database = `${fixture.environment}/databases`;
    const shown = {
      backup: {
        lastSucceededAt: ended.toISOString(),
        underway: false,
        level: 'unscheduled',
        schedule: null,
      },
    };
    expect((await fixture.get(database).expect(200)).body).toMatchObject({ items: [shown] });
    expect((await fixture.get(`${database}/${databaseId}`).expect(200)).body).toMatchObject(shown);
  });

  it('keeps a backup once its database is deleted', async () => {
    const { id } = await recorded({ ...succeeded(5), targetId: null });
    await admin.query('BEGIN');
    try {
      await admin.query('DELETE FROM volumes WHERE database_id = $1', [databaseId]);
      await admin.query('DELETE FROM databases WHERE id = $1', [databaseId]);
      const { rows } = await admin.query('SELECT database_id, database_name FROM backups');
      expect(rows).toEqual([{ database_id: null, database_name: 'orders-db' }]);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await store((each) => each.find(path(), id))).toBeDefined();
  });

  it('keeps each backup to its organization, and its random bytes to itself', async () => {
    const first = await recorded({ ...succeeded(5), targetId: null });
    const second = await recorded({ targetId: null });
    const secret = async ({ id, organizationId }: Backup) =>
      (await store((each) => each.secret({ id, organizationId }))).expose();
    expect(await secret(first)).toMatch(/^[0-9a-f]{64}$/);
    expect(await secret(first)).not.toBe(await secret(second));
    const { rows } = await admin.query<{ text: string }>(
      'SELECT to_jsonb(b)::text AS text FROM backups b WHERE id = $1',
      [first.id],
    );
    expect(rows[0].text).not.toContain(await secret(first));
    const foreign = fixture.foreignId;
    expect(await store((each) => each.lock(first.id), foreign)).toBeUndefined();
    expect(await store((each) => each.underway({ databaseId }), foreign)).toBe(false);
    await store((each) => each.change(second.id, { attempt: 9 }, new Date()), foreign);
    expect(await store((each) => each.find(path(), second.id))).toEqual(second);
    // Those of another backup do not decrypt in its place.
    await admin.query(
      'UPDATE backups SET secret_enc = (SELECT secret_enc FROM backups WHERE id = $2) WHERE id = $1',
      [first.id, second.id],
    );
    await expect(secret(first)).rejects.toThrow();
  });

  it('holds the rules in the database, whatever writes there', async () => {
    await recorded({ ...succeeded(5), targetId: null });
    const update = (change: string) => admin.query(`UPDATE backups SET ${change}`);
    await expect(update("state = 'done', ended_at = NULL")).rejects.toThrow(/state_check/);
    await expect(update('upload_id = NULL')).rejects.toThrow(/archive_check/);
    await expect(update("failure = 'AccessDenied: AKIA'")).rejects.toThrow(/failure_check/);
    await expect(update("state = 'failed'")).rejects.toThrow(/failed_check/);
    await expect(update('ended_at = NULL')).rejects.toThrow(/ended_check/);
    await expect(update('retry_at = now()')).rejects.toThrow(/waiting_check/);
    await expect(update("object_key = '../up'")).rejects.toThrow(/object_key_check/);
    await expect(update('part_size_bytes = 1')).rejects.toThrow(/part_size_bytes_check/);
    await expect(update("sha256 = 'x'")).rejects.toThrow(/sha256_check/);
    await expect(update(`organization_id = '${fixture.foreignId}'`)).rejects.toThrow(/fkey/);
  });
});
