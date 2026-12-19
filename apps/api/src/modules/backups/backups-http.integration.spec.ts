import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { backupRow, databaseRow, insertRow, volumeBackupRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { BACKUP_STORAGE, BACKUP_TARGET_STORE, type BackupTargetStore } from './application/ports';

interface Body {
  readonly id: string;
  readonly state: string;
  readonly destination: { readonly targetId: string | null; readonly objectKey: string };
}

/** The routes of backups (ADR 0038, M5.2d): who may use them, and what they refuse. */
describe('backups over HTTP with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let databaseId: string;
  let database: string;
  let backups: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: BACKUP_STORAGE, value: new MemoryBackupStorage() },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    await enrollTestNode(fixture, {
      name: 'edge-1',
      facts: {
        hostname: 'edge-1',
        architecture: 'amd64',
        agent_version: '0.1.0',
        cpu_count: 4,
        memory_bytes: 8 * 2 ** 30,
        disk_free_bytes: 500 * 2 ** 30,
      },
    });
    const created = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'orders-db',
        engine: 'postgresql',
        diskBytes: 100 * 2 ** 30,
      })
      .expect(201);
    databaseId = (created.body as Body).id;
    database = `${fixture.environment}/databases/${databaseId}`;
    backups = `${database}/backups`;
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() + interval '1 hour'");
  });

  const settle = (state: string) =>
    admin.query(
      `UPDATE databases SET state = $1::varchar, failure = $2,
         previous_image = CASE WHEN $1::varchar = 'updating' THEN image END`,
      [state, state === 'failed' ? 'The server did not answer in time.' : null],
    );
  const end = () =>
    admin.query(
      `UPDATE backups SET state = 'failed', failure = 'dump_failed', retry_at = NULL,
         ended_at = now() WHERE ended_at IS NULL`,
    );
  const refusal = async (path: string, body: object = {}) =>
    ((await fixture.post(path, 'owner', body).expect(409)).body as { code: string }).code;
  const recorded = async () => (await admin.query('SELECT 1 FROM backups')).rowCount;
  const addTarget = () =>
    fixture.database.runTenant(fixture.organizationId, () =>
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

  it('refuses what cannot be made, with the reason, and records nothing', async () => {
    for (const state of ['creating', 'starting', 'updating', 'stopping', 'stopped', 'failed']) {
      await settle(state);
      expect(await refusal(backups), state).toBe('database_not_running');
    }
    await settle('running');
    expect(await refusal(backups)).toBe('backup_target_missing');
    await addTarget();
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() - interval '5 minutes'");
    expect(await refusal(backups)).toBe('server_unreachable');
    await admin.query(
      `UPDATE nodes SET last_heartbeat_at = now() + interval '1 hour',
         facts = facts || '{"agent_version":"0.1.0-beta.3"}'`,
    );
    expect(await refusal(backups)).toBe('agent_upgrade_required');
    await admin.query(`UPDATE nodes SET facts = facts || '{"agent_version":"0.1.0"}'`);
    await admin.query("UPDATE nodes SET status = 'removed'");
    expect(await refusal(backups)).toBe('database_server_removed');
    await admin.query("UPDATE nodes SET status = 'ready'");
    await fixture.post(backups.replace(databaseId, 'invalid'), 'owner', {}).expect(400);
    await fixture
      .post(backups.replace(databaseId, fixture.organizationId), 'owner', {})
      .expect(404);
    expect(await recorded()).toBe(0);
    expect((await admin.query('SELECT 1 FROM external_operations')).rowCount).toBe(0);
  });

  it('records one at a time, to the default target, and shows it', async () => {
    const both = await Promise.all([
      fixture.post(backups, 'owner', {}),
      fixture.post(backups, 'owner', {}),
    ]);
    expect(both.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(both.find(({ status }) => status === 409)?.body).toMatchObject({
      code: 'backup_running',
    });
    const created = both.find(({ status }) => status === 201)?.body as Body;
    expect(created).toMatchObject({
      databaseId,
      databaseName: 'orders-db',
      engine: 'postgresql',
      major: '18',
      state: 'starting',
      attempt: 1,
      failure: null,
      retryAt: null,
      destination: { endpoint: 'https://s3.example.com', bucket: 'acme-backups' },
      sizeBytes: null,
      sha256: null,
      endedAt: null,
    });
    expect(created.destination.objectKey).toMatch(
      new RegExp(
        `^shipkeep/databases/orders-db-${databaseId}/[0-9]{8}T[0-9]{6}Z-${created.id}-1\\.dump\\.age$`,
      ),
    );
    const read = await fixture.get(`${backups}/${created.id}`, 'environmentViewer').expect(200);
    expect(read.body).toEqual(created);
    const listed = await fixture.get(backups, 'environmentViewer').expect(200);
    expect(listed.body).toEqual({ items: [created], truncated: false });
    // Twice the 100 GiB it was declared with need larger parts than the smallest ones.
    const { rows } = await admin.query('SELECT part_size_bytes FROM backups');
    expect(rows).toEqual([{ part_size_bytes: 21 * 2 ** 20 }]);
    const [event] = await auditLog().findMany({ where: { action: 'database.backup_requested' } });
    expect(event).toMatchObject({ actorId: fixture.actors.owner.id, targetId: databaseId });
    expect(event.metadata).toMatchObject({ backupId: created.id, name: 'orders-db' });
    await end();
  });

  it('gives a backup up once, and not once its server sent it', async () => {
    const { id } = (await fixture.post(backups, 'owner', {}).expect(201)).body as Body;
    const cancel = `${backups}/${id}/cancel`;
    for (let again = 0; again < 2; again++)
      expect((await fixture.post(cancel, 'owner', {}).expect(200)).body).toMatchObject({
        state: 'cancelling',
      });
    expect(
      await auditLog().findMany({ where: { action: 'database.backup_cancel_requested' } }),
    ).toHaveLength(1);
    await admin.query(
      `UPDATE backups SET state = 'completing', upload_id = 'u', size_bytes = 1, parts = 1,
         sha256 = repeat('a', 64), cancelled_at = NULL WHERE ended_at IS NULL`,
    );
    expect(await refusal(cancel)).toBe('backup_completing');
    await end();
    expect(await refusal(cancel)).toBe('backup_ended');
    expect((await fixture.get(`${backups}/${id}`).expect(200)).body).toMatchObject({
      state: 'failed',
      failure: { reason: 'dump_failed', message: expect.stringMatching(/dump failed/) as string },
    });
    await fixture.post(`${backups}/${databaseId}/cancel`, 'owner', {}).expect(404);
  });

  it('follows the rule of a deployment: developers on unprotected environments only', async () => {
    const [{ id }] = ((await fixture.get(backups).expect(200)).body as { items: Body[] }).items;
    const before = await recorded();
    for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const) {
      await fixture.post(backups, actor, {}).expect(404);
      await fixture.post(`${backups}/${id}/cancel`, actor, {}).expect(404);
    }
    await fixture.get(backups, 'outsider').expect(404);
    await fixture.get(`${backups}/${id}`, 'outsider').expect(404);
    expect(await recorded()).toBe(before);
    await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: 'production', protected: false })
      .expect(200);
    await fixture.post(backups, 'environmentViewer', {}).expect(404);
    await fixture.post(backups, 'environmentDeveloper', {}).expect(201);
    await end();
    // Another environment's path does not reach it, nor another database's.
    const other = await fixture
      .post(`${fixture.project}/environments`, 'owner', { name: 'staging' })
      .expect(201);
    const elsewhere = `${fixture.project}/environments/${(other.body as Body).id}`;
    await fixture.get(`${elsewhere}/databases/${databaseId}/backups`).expect(404);
    await fixture.get(`${elsewhere}/databases/${databaseId}/backups/${id}`).expect(404);
    await fixture.get(`${fixture.environment}/databases/${id}/backups/${id}`).expect(404);
  });

  interface Listed {
    readonly items: readonly {
      readonly id: string;
      readonly subject: string;
      readonly databaseName: string | null;
      readonly databaseId: string | null;
    }[];
    readonly truncated: boolean;
  }
  const read = async (query: string) =>
    (await fixture.get(`${fixture.environment}/backups${query}`, 'environmentViewer').expect(200))
      .body as Listed;

  it('finds those of deleted databases behind any number of a live one', async () => {
    const all = `${fixture.environment}/backups`;
    const live = databaseRow(fixture, { name: 'orders-db' });
    const of = (count: number, overrides: object) =>
      Promise.all(
        Array.from({ length: count }, (_, index) =>
          insertRow(
            admin,
            'backups',
            backupRow(
              { ...live, id: databaseId },
              { object_key: `shipkeep/databases/x-1/${String(index)}.dump.age`, ...overrides },
            ),
          ),
        ),
      );
    const left = { database_id: null, database_name: 'old-db' };
    await of(1, left);
    await of(101, {});
    // A volume never had a database: its backups are those of no deleted one.
    const ofVolume = volumeBackupRow({ ...live, id: databaseId });
    await insertRow(admin, 'backups', ofVolume);
    // Whatever is live fills the last 100: the list says that it stops there.
    const everything = await read('');
    expect(everything.items).toHaveLength(100);
    expect(everything.items[0]).toMatchObject({
      id: ofVolume.id,
      subject: 'volume',
      applicationName: 'files',
      volumeName: 'data',
      databaseName: null,
      engine: null,
    });
    expect(everything.items.slice(1).every((one) => one.databaseId === databaseId)).toBe(true);
    expect(everything.truncated).toBe(true);
    const deleted = await read('?deleted=true');
    expect(deleted.items.map((one) => one.databaseName)).toEqual(['old-db']);
    expect(deleted.truncated).toBe(false);
    await of(100, left);
    const many = await read('?deleted=true');
    expect(many.items).toHaveLength(100);
    expect(many.items.every((one) => one.subject === 'database')).toBe(true);
    expect(many.truncated).toBe(true);
    expect((await read('?deleted=true&subject=database')).items).toEqual(many.items);
    for (const query of ['?deleted=false', '?deleted=', '?deleted=true&deleted=true'])
      await fixture.get(`${all}${query}`).expect(400);
    await fixture.get(`${all}?deleted=true`, 'outsider').expect(404);
  });

  it('finds those of deleted volumes behind any number of one that is there', async () => {
    const environment = databaseRow(fixture);
    const volumeId = uuidv7();
    await admin.query(
      `INSERT INTO volumes (id, organization_id, project_id, environment_id, node_id, name,
         docker_name, size_bytes, detached_at, created_at, updated_at)
       SELECT $1, $2, $3, $4, id, 'data', 'sk-vol-files-data', 1073741824, now(), now(), now()
       FROM nodes`,
      [volumeId, fixture.organizationId, fixture.projectId, fixture.environmentId],
    );
    const of = (count: number, overrides: Readonly<Record<string, unknown>>) =>
      Promise.all(
        Array.from({ length: count }, () =>
          insertRow(admin, 'backups', volumeBackupRow(environment, overrides)),
        ),
      );
    const ids = ({ items }: Listed) => items.map(({ id }) => id).sort();
    const left = Array.from({ length: 2 }, () => uuidv7());
    for (const id of left) await of(1, { id, volume_name: 'gone' });
    // Detached, that volume is still there: so are its backups, on its own page.
    await of(101, { volume_id: volumeId });
    const deleted = await read('?deleted=true&subject=volume');
    expect(ids(deleted)).toEqual(expect.arrayContaining([...left]));
    expect(deleted.items.every((one) => one.subject === 'volume')).toBe(true);
    expect(deleted.truncated).toBe(false);
    for (const query of ['', '?subject=volume']) {
      const last = await read(query);
      expect(last.items).toHaveLength(100);
      expect(last.truncated).toBe(true);
      expect(ids(last)).not.toEqual(expect.arrayContaining([left[0]]));
    }
    // Databases stay what `deleted` alone means, and one kind is asked for at a time.
    for (const query of ['?deleted=true', '?subject=database']) {
      const databases = (await read(query)).items;
      expect(databases.length).toBeGreaterThan(0);
      expect(databases.every((one) => one.subject === 'database')).toBe(true);
    }
    for (const query of ['?subject=', '?subject=all', '?subject=volume&subject=database'])
      await fixture.get(`${fixture.environment}/backups${query}`).expect(400);
    await fixture.get(`${fixture.environment}/backups?subject=volume`, 'outsider').expect(404);
  });

  it('asks for nothing new while the organization is suspended', async () => {
    const suspend = (reason: string | null) =>
      admin.query(
        `UPDATE organizations SET suspension_reason = $2::varchar,
           suspended_at = CASE WHEN $2::varchar IS NULL THEN NULL ELSE now() END WHERE id = $1`,
        [fixture.organizationId, reason],
      );
    await suspend('abuse');
    const refused = await fixture.post(backups, 'owner', {});
    await suspend(null);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'organization_suspended' });
  });
});
