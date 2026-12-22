import { create } from '@bufbuild/protobuf';
import { Secret } from '@shipkeep/domain';
import { type ActionRequest, ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { storedTarget } from '../../testing/backed-up-database';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';
import type { TenantActor } from '../../testing/tenant-personas';
import { BACKUP_STORAGE, BACKUP_STORE, type BackupStore } from '../backups/application/ports';
import { type Backup, type DatabaseBackup, ofDatabase } from '../backups/domain/backup';
import { AgentActions } from '../fleet/application/agent-actions';
import { TransferSigning } from '../fleet/application/transfer-signing';
import { ApiTokenCommands } from '../identity/application/api-token-commands';

import { DatabaseRuns } from './application/database-runs';

type Action = ActionRequest['action'];
type Restore = Extract<Action, { case: 'restoreDatabase' }>['value'];
interface Shown {
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly failure: string | null;
  readonly major: string;
  readonly server: { readonly id: string };
  readonly restore: { readonly backupId: string; readonly state: string } | null;
}

const MiB = 2 ** 20;
const GiB = 2 ** 30;
const MINUTE = 60_000;
const IDENTITY = 'AGE-SECRET-KEY-PQ-1FAKE';
const RANDOM = 'c'.repeat(64);
const STEPS = [
  'ensureNetwork',
  'pullImage',
  'ensureVolume',
  'stopContainer',
  'removeContainer',
  'createContainer',
  'startContainer',
  'configureDatabase',
  'restoreDatabase',
] as const;
const INTERRUPTED = 'the agent stopped during the backup or the restore';

/**
 * A backup restored into a new database (ADR 0038, section 7, M5.3b) with PostgreSQL and the
 * restricted runtime role, its server and the storage played here.
 */
describe('a backup restored into a new database', () => {
  const storage = new MemoryBackupStorage();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let targetId: string;
  let staging: { id: string; path: string };
  /** The time of the control plane. */
  let now: number;

  // The control plane's power: cut once this many of its transactions committed, or were about to.
  let steps = Infinity;
  let taken = 0;
  let dead = false;
  const step = () => {
    if (!dead && taken++ >= steps) dead = true;
    if (dead) throw new Error('the control plane was killed');
  };
  const power = () => {
    steps = Infinity;
    taken = 0;
    dead = false;
  };

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: BACKUP_STORAGE, value: storage }]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await server('edge-1');
    const { id } = (
      await fixture
        .post(`${fixture.project}/environments`, 'owner', { name: 'staging' })
        .expect(201)
    ).body as { id: string };
    staging = { id, path: `${fixture.project}/environments/${id}` };
    await fixture
      .post(`${staging.path}/settings`, 'owner', { name: 'staging', protected: false })
      .expect(200);
    const { database } = fixture;
    const real = database.runTenant.bind(database);
    database.runTenant = async (organizationId, work) => {
      if (database.inTransaction()) return real(organizationId, work);
      if (dead) throw new Error('the control plane was killed');
      const result = await real(organizationId, async () => {
        const done = await work();
        step();
        return done;
      });
      step();
      return result;
    };
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    power();
    now = Date.now();
    await admin.query("UPDATE databases SET state = 'deleting', failure = NULL");
    for (const table of [
      'restores',
      'database_logins',
      'allocations',
      'volumes',
      'databases',
      'backups',
      'backup_targets',
    ])
      await admin.query(`DELETE FROM ${table}`);
    await admin.query("UPDATE agent_actions SET state = 'failed' WHERE completed_at IS NULL");
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() + interval '30 days'");
    await fixture.prisma.identityThrottle.deleteMany();
    targetId = await storedTarget(fixture);
  });

  const server = (name: string) =>
    enrollTestNode(fixture, {
      name,
      facts: {
        hostname: name,
        architecture: 'amd64',
        cpu_count: 16,
        memory_bytes: 64 * GiB,
        disk_free_bytes: 500 * GiB,
        agent_version: '0.1.0',
      },
    });
  const tenant = <T>(work: () => Promise<T>) =>
    fixture.database.runTenant(fixture.organizationId, work);
  const clock = () => new Date(now);

  /** A good backup of production's orders-db, which was larger than a database is by default. */
  async function backedUp(changes: Partial<DatabaseBackup> = {}): Promise<Backup> {
    const at = new Date();
    const backup: DatabaseBackup = {
      id: uuidv7(),
      organizationId: fixture.organizationId,
      projectId: fixture.projectId,
      environmentId: fixture.environmentId,
      ...ofDatabase({
        // It was deleted since.
        databaseId: null,
        databaseName: 'orders-db',
        engine: 'postgresql',
        major: '17',
        cpuMillis: 2000,
        memoryBytes: 2 * GiB,
      }),
      diskBytes: 20 * GiB,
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
      createdAt: at,
      updatedAt: at,
      endedAt: at,
      scheduled: false,
      scheduleId: null,
      deletedAt: null,
      ...changes,
    };
    await tenant(() =>
      fixture.app.get<BackupStore>(BACKUP_STORE).insert(backup, new Secret(RANDOM)),
    );
    return backup;
  }
  const restore = (
    { id }: Pick<Backup, 'id'>,
    body: object = {},
    actor: TenantActor = 'owner',
    from = fixture.environment,
  ) => fixture.post(`${from}/backups/${id}/restore`, actor, { name: 'orders-copy', ...body });
  const restored = async (backup: Backup, body: object = {}) =>
    (await restore(backup, body).expect(201)).body as Shown;
  const path = ({ id }: Pick<Shown, 'id'>, environment = fixture.environment) =>
    `${environment}/databases/${id}`;
  const read = async (database: Pick<Shown, 'id'>, environment?: string) =>
    (await fixture.get(path(database, environment)).expect(200)).body as Shown;
  const start = async (database: Pick<Shown, 'id'>) =>
    (await fixture.post(`${path(database)}/start`, 'owner', {}).expect(200)).body as Shown;
  const run = (id: string) => fixture.app.get(DatabaseRuns).run(fixture.organizationId, id, clock);

  /** Answers what one server is sent, with what `refuse` says in place of a success. */
  async function serve(
    refuse: (action: Action) => string | undefined = () => undefined,
    node = nodeId,
  ): Promise<Action[]> {
    const identity = { organizationId: fixture.organizationId, nodeId: node, serial: '' };
    const seen: Action[] = [];
    for (const { action, actionId } of await fixture.app
      .get(AgentActions)
      .deliverable(identity, new Set(), clock())) {
      seen.push(action);
      const error = refuse(action);
      if (action.case === 'restoreDatabase' && !error) {
        // It reads the three parts of the archive.
        const signed = await fixture.app
          .get(TransferSigning)
          .sign(identity, { actionId, firstPart: 1, count: 3 }, clock());
        expect(signed?.parts).toHaveLength(3);
      }
      await fixture.app.get(AgentActions).record(
        identity,
        create(ActionUpdateSchema, {
          actionId,
          state: error ? OperationState.COMPENSATED : OperationState.SUCCEEDED,
          ...(error ? { error } : {}),
        }),
        clock(),
      );
    }
    return seen;
  }
  /** Plays the server until the operation ends. Returns what it was asked, in order. */
  async function agent(
    { id }: Pick<Shown, 'id'>,
    refuse?: (action: Action) => string | undefined,
    node?: string,
  ): Promise<Action[]> {
    const seen: Action[] = [];
    for (let round = 0; (await run(id)) === 'wait'; round++) {
      if (round > 30) throw new Error('the operation never ends');
      seen.push(...(await serve(refuse, node)));
    }
    return seen;
  }
  const kinds = (actions: readonly Action[]) => actions.map((action) => action.case);
  const restoreOf = (actions: readonly Action[]) =>
    actions.find((action) => action.case === 'restoreDatabase')?.value as Restore;
  const mounted = (actions: readonly Action[]) =>
    actions.flatMap((action) =>
      action.case === 'createContainer'
        ? (action.value.spec?.mounts ?? []).map(({ source }) => source.value)
        : [],
    );
  const volumes = async () =>
    (
      await admin.query<{ name: string; docker_name: string; detached: boolean }>(
        'SELECT name, docker_name, detached_at IS NOT NULL AS detached FROM volumes ORDER BY created_at, id',
      )
    ).rows;
  const audited = async () =>
    (
      await auditLog().findMany({
        where: { action: { startsWith: 'database.' } },
        orderBy: { id: 'asc' },
      })
    ).map(({ action, actorId, metadata }) => ({
      action,
      actorId,
      ...(metadata as Record<string, unknown>),
    }));

  it('creates it as the backed up one was, then fills it before anybody can use it', async () => {
    const backup = await backedUp();
    const before = (await audited()).length;
    const database = await restored(backup);
    expect(database).toMatchObject({
      name: 'orders-copy',
      engine: 'postgresql',
      major: '17',
      cpuMillis: 2000,
      memoryBytes: 2 * GiB,
      diskBytes: 20 * GiB,
      state: 'restoring',
      failure: null,
      address: 'orders-copy.production.project.internal',
      restore: { backupId: backup.id, inPlace: false, state: 'restoring', failure: null },
    });
    // No application connects to it before it holds the backup.
    await fixture
      .post(`${fixture.environment}/databases/${database.id}/backups`, 'owner', {})
      .expect(409);

    const asked = await agent(database);
    expect(kinds(asked)).toEqual(STEPS);
    expect(restoreOf(asked)).toMatchObject({
      containerId: expect.stringMatching(/^sk-orders-copy-.*-db$/) as string,
      database: 'app',
      expectedSizeBytes: BigInt(33 * MiB),
      expectedSha256: 'b'.repeat(64),
      s3Target: {
        endpointHost: 's3.example.com',
        objectKey: backup.objectKey,
        identity: IDENTITY,
        firstLine: `shipkeep-backup 1 ${backup.id} postgresql-17 ${RANDOM}`,
        recipient: '',
        presignedUrl: '',
      },
    });
    expect(await read(database)).toMatchObject({
      state: 'running',
      failure: null,
      restore: { backupId: backup.id, state: 'succeeded', failure: null },
    });
    const owner = fixture.actors.owner.id;
    expect((await audited()).slice(before)).toEqual([
      expect.objectContaining({
        action: 'database.created',
        actorId: owner,
        databaseId: database.id,
        backupId: backup.id,
      }),
      expect.objectContaining({
        action: 'database.backup_restore_requested',
        actorId: owner,
        environmentId: fixture.environmentId,
        backupId: backup.id,
        intoDatabaseId: database.id,
        intoEnvironmentId: fixture.environmentId,
      }),
      expect.objectContaining({
        action: 'database.restored',
        databaseId: database.id,
        backupId: backup.id,
        from: 'restoring',
      }),
    ]);
  });

  it('goes into another environment, on another server and in a later version, when asked', async () => {
    const backup = await backedUp();
    // Its target is not the default any more.
    await admin.query('UPDATE backup_targets SET is_default = false');
    // After `edge-1` by name, which breaks the tie between equal servers: the others stay there.
    const other = await server(`other-${uuidv7().slice(-6)}`);
    const body = { environmentId: staging.id, serverId: other, major: '18', diskBytes: 30 * GiB };
    const database = await restored(backup, body);
    expect(database).toMatchObject({
      major: '18',
      diskBytes: 30 * GiB,
      memoryBytes: 2 * GiB,
      address: 'orders-copy.staging.project.internal',
      server: { id: other },
    });
    const asked = await agent(database, undefined, other);
    expect(kinds(asked)).toEqual(STEPS);
    expect(restoreOf(asked).s3Target?.firstLine).toContain('postgresql-17');
    expect((await read(database, staging.path)).state).toBe('running');
  });

  it('leaves no key, random bytes or address behind', async () => {
    const database = await restored(await backedUp());
    await agent(database);
    const { rows } = await admin.query<{ text: string }>(
      `SELECT to_jsonb(r)::text AS text FROM restores r
       UNION ALL SELECT to_jsonb(d)::text FROM databases d
       UNION ALL SELECT to_jsonb(e)::text FROM audit_events e
       UNION ALL SELECT to_jsonb(a)::text FROM agent_actions a
       UNION ALL SELECT to_jsonb(j)::text FROM shipkeep_jobs.job j`,
    );
    const kept = rows.map(({ text }) => text).join('\n');
    expect(rows.length).toBeGreaterThan(10);
    expect(kept).not.toMatch(/AGE-SECRET-KEY|X-Amz|s3\.example\.com/);
    expect(kept).not.toContain(RANDOM);
    const answer = JSON.stringify(await read(database));
    expect(answer).not.toMatch(/AGE-SECRET-KEY|s3\.example\.com|acme-backups/);
  });

  it('says why a step failed, and begins again on the same volume when nothing is in it', async () => {
    const database = await restored(await backedUp());
    for (const failing of STEPS) {
      await agent(database, ({ case: kind }) =>
        kind !== failing
          ? undefined
          : kind === 'restoreDatabase'
            ? 'the archive is not in the bucket'
            : 'action failed',
      );
      const failed = await read(database);
      expect(failed, failing).toMatchObject({
        state: 'failed',
        failure: expect.any(String) as string,
        restore: { state: 'failed', failure: failed.failure },
      });
      // Never started without its data.
      expect((await start(database)).state, failing).toBe('restoring');
    }
    expect(
      (await audited()).filter(({ action }) => action === 'database.restore_requested'),
    ).toHaveLength(STEPS.length);
    expect(kinds(await agent(database))).toEqual(STEPS);
    expect((await read(database)).state).toBe('running');
    expect(await volumes()).toEqual([
      { name: 'data', docker_name: expect.stringMatching(/-data$/) as string, detached: false },
    ]);
  });

  it('begins again in another volume when part of the backup may be in the first', async () => {
    const database = await restored(await backedUp());
    const first = mounted(
      await agent(database, ({ case: kind }) =>
        kind === 'restoreDatabase' ? INTERRUPTED : undefined,
      ),
    );
    expect(await read(database)).toMatchObject({
      state: 'failed',
      failure: expect.stringMatching(/the agent stopped/) as string,
    });
    // A stop in between does not make it forget.
    await fixture.post(`${path(database)}/stop`, 'owner', {}).expect(200);
    await agent(database);
    expect((await read(database)).state).toBe('stopped');
    expect((await start(database)).state).toBe('restoring');

    const asked = await agent(database);
    expect(kinds(asked)).toEqual(STEPS);
    expect((await read(database)).state).toBe('running');
    const second = mounted(asked);
    expect(second).not.toEqual(first);
    const day = new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
    expect(await volumes()).toEqual([
      { name: `${database.name}-data-${day}-3`, docker_name: first[0], detached: true },
      { name: 'data', docker_name: second[0], detached: false },
    ]);
    expect(asked.find((action) => action.case === 'ensureVolume')?.value).toMatchObject({
      name: second[0],
      mustExist: false,
    });
    expect((await audited()).at(-2)).toMatchObject({
      action: 'database.restore_requested',
      detachedVolume: `${database.name}-data-${day}-3`,
    });
    // It starts like any other from then on, on the volume that holds the data.
    await fixture.post(`${path(database)}/restart`, 'owner', {}).expect(200);
    expect(mounted(await agent(database))).toEqual(second);
  });

  it('gives MySQL the login it restores under, and leaves the volume of any failure', async () => {
    const backup = await backedUp({ engine: 'mysql', major: '8.4' });
    const database = await restored(backup);
    expect(database).toMatchObject({ engine: 'mysql', major: '8.4' });
    const failed = await agent(database, ({ case: kind }) =>
      kind === 'restoreDatabase' ? "the database's restore failed" : undefined,
    );
    const configured = failed.find((action) => action.case === 'configureDatabase')?.value;
    expect(restoreOf(failed)).toMatchObject({
      login: { name: 'app', password: expect.stringMatching(/^[0-9A-Za-z]{43}$/) as string },
      s3Target: { firstLine: `shipkeep-backup 1 ${backup.id} mysql-8.4 ${RANDOM}` },
    });
    expect(configured).toMatchObject({ logins: [{ ...restoreOf(failed).login }] });
    expect((await read(database)).state).toBe('failed');

    // Its tables are not created in a transaction: what came before the failure is there.
    expect((await start(database)).state).toBe('restoring');
    const again = await agent(database);
    expect(mounted(again)).not.toEqual(mounted(failed));
    expect((await read(database)).state).toBe('running');
    expect((await volumes()).map(({ detached }) => detached)).toEqual([true, false]);
  });

  it('has the administrator of Redis load the backup, with the password of the new database', async () => {
    const backup = await backedUp({ engine: 'redis', major: '8.2' });
    const database = await restored(backup);
    const failed = await agent(database, ({ case: kind }) =>
      kind === 'restoreDatabase' ? 'the server has no room to restore the backup' : undefined,
    );
    const configured = failed.find((action) => action.case === 'configureDatabase')?.value;
    expect(restoreOf(failed).login).toBeUndefined();
    expect(restoreOf(failed).administratorPassword).toMatch(/^[0-9A-Za-z]{43}$/);
    expect(configured).toMatchObject({
      administratorPassword: restoreOf(failed).administratorPassword,
    });
    expect(await read(database)).toMatchObject({ state: 'failed' });
    // It may have loaded a part: the next try has a volume of its own.
    expect((await start(database)).state).toBe('restoring');
    const again = await agent(database);
    expect(mounted(again)).not.toEqual(mounted(failed));
    expect((await read(database)).state).toBe('running');
  });

  it('goes on from anywhere after the control plane was killed', async () => {
    const backup = await backedUp();
    let cut = 0;
    for (; ; cut++) {
      await admin.query("UPDATE databases SET state = 'deleting', failure = NULL");
      for (const table of ['restores', 'database_logins', 'allocations', 'volumes', 'databases'])
        await admin.query(`DELETE FROM ${table}`);
      const database = await restored(backup);
      power();
      steps = cut;
      let killed = false;
      const asked: Action[] = [];
      for (let round = 0; ; round++) {
        if (round > 40) throw new Error('the restore never ends');
        try {
          if ((await run(database.id)) === 'done') break;
          asked.push(...(await serve()));
        } catch {
          killed = true;
          power();
        }
      }
      power();
      expect(await read(database), `killed after ${String(cut)}`).toMatchObject({
        state: 'running',
        restore: { state: 'succeeded' },
      });
      // Each step is asked once, whatever its server hears twice.
      const { rows } = await admin.query<{ count: string }>(
        "SELECT count(*) FROM agent_actions WHERE idempotency_key LIKE 'db:' || $1 || ':%'",
        [database.id],
      );
      expect(rows[0].count).toBe(String(STEPS.length));
      expect((await volumes()).length).toBe(1);
      if (!killed) break;
    }
    expect(cut).toBeGreaterThan(20);
  }, 120_000);

  it('gives up on a server that stays away for an hour, and signs nothing more for it', async () => {
    const database = await restored(await backedUp());
    while (kinds(await serve()).at(-1) !== 'configureDatabase') await run(database.id);
    expect(await run(database.id)).toBe('wait');
    now = Date.now();
    await admin.query('UPDATE nodes SET last_heartbeat_at = $1', [new Date(now)]);
    now += 59 * MINUTE;
    expect(await run(database.id)).toBe('wait');
    now += MINUTE;
    expect(await run(database.id)).toBe('done');
    expect(await read(database)).toMatchObject({
      state: 'failed',
      failure: expect.stringMatching(/stopped answering/) as string,
    });
    // It comes back, and still has the action.
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    const late = await fixture.app.get(AgentActions).deliverable(identity, new Set(), clock());
    expect(kinds(late.map(({ action }) => action))).toEqual(['restoreDatabase']);
    const { actionId } = late[0];
    expect(
      await fixture.app
        .get(TransferSigning)
        .sign(identity, { actionId, firstPart: 1, count: 1 }, clock()),
    ).toBeUndefined();
    // What it may have written is left behind.
    await start(database);
    expect((await volumes()).map(({ detached }) => detached)).toEqual([true, false]);
  });

  it('says so when its target cannot be read any more, before anything is asked', async () => {
    const backup = await backedUp();
    const database = await restored(backup);
    await admin.query("UPDATE backup_targets SET identity_enc = '\\x00'");
    expect(kinds(await agent(database))).toEqual(STEPS.slice(0, -1));
    expect(await read(database)).toMatchObject({
      state: 'failed',
      failure: expect.stringMatching(/cannot be read/) as string,
    });
    const again = await fixture.post(`${path(database)}/start`, 'owner', {}).expect(409);
    expect(again.body).toMatchObject({ code: 'backup_target_unreadable' });
    expect((await restore(backup, { name: 'other-db' }).expect(409)).body).toMatchObject({
      code: 'backup_target_unreadable',
    });
  });

  it('is refused as a creation is, and records nothing', async () => {
    const backup = await backedUp();
    for (const [body, status, code] of [
      [{ name: 'Orders' }, 400, undefined],
      [{ major: '16' }, 400, 'backup_major_newer'],
      [{ major: '12' }, 400, 'invalid_database_version'],
      [{ memoryBytes: 1 }, 400, undefined],
      [{ engine: 'postgresql' }, 400, undefined],
      [{ memoryBytes: 512 * GiB }, 409, 'database_not_placed'],
      [{ serverId: uuidv7() }, 404, undefined],
      [{ environmentId: uuidv7() }, 404, undefined],
      // That environment is not one of that project.
      [{ projectId: fixture.siblingProjectId }, 404, undefined],
    ] as const) {
      const refused = await restore(backup, body);
      expect([refused.status, JSON.stringify(body)]).toEqual([status, JSON.stringify(body)]);
      if (code) expect(refused.body).toMatchObject({ code });
    }
    const failed = await backedUp({ state: 'failed', failure: 'dump_failed' });
    expect((await restore(failed).expect(409)).body).toMatchObject({
      code: 'backup_not_succeeded',
    });
    const orphan = await backedUp({ targetId: null });
    expect((await restore(orphan).expect(409)).body).toMatchObject({
      code: 'backup_target_removed',
    });
    expect((await admin.query('SELECT 1 FROM databases')).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM restores')).rowCount).toBe(0);
    await restored(backup);
    const taken = await restore(backup).expect(409);
    expect(taken.body).toMatchObject({ code: 'database_name_taken' });
  });

  it('needs the right to deploy where the backup comes from, and where it goes', async () => {
    const backup = await backedUp();
    const into = { environmentId: staging.id };
    // Developers deploy to staging, and only read production: its data does not follow them.
    await fixture.get(`${fixture.environment}/backups`, 'projectDeveloper').expect(200);
    await fixture
      .post(`${staging.path}/databases`, 'projectDeveloper', {
        name: 'mine-db',
        engine: 'postgresql',
      })
      .expect(201);
    for (const actor of [
      'projectDeveloper',
      'projectViewer',
      'environmentViewer',
      'outsider',
    ] as const)
      expect((await restore(backup, into, actor)).status, actor).toBe(404);
    // Nor does the right on production alone give one elsewhere.
    expect((await restore(backup, into, 'environmentAdmin')).status).toBe(404);
    await restore(backup, into, 'projectAdmin').expect(201);
    // A backup of staging, by a developer.
    const ours = await backedUp({ environmentId: staging.id });
    const copy = { name: 'ours-copy', environmentId: staging.id };
    await restore(ours, copy, 'projectDeveloper', staging.path).expect(201);

    // Another organization's path, or another environment's, does not reach it.
    const foreign = fixture.environment.replace(fixture.organizationId, fixture.foreignId);
    expect((await restore(backup, {}, 'owner', foreign)).status).toBe(404);
    expect((await restore(backup, {}, 'owner', staging.path)).status).toBe(404);
  });

  it('asks the same of an API token', async () => {
    const backup = await backedUp();
    const { organizationId, projectId, environmentId } = fixture;
    const scope = (id: string) => ({
      permission: 'deploy.run' as const,
      organizationId,
      projectId,
      environmentId: id,
    });
    const restoreWith = async (...environments: string[]) => {
      const { token } = await fixture.app.get(ApiTokenCommands).create(
        fixture.owner,
        {
          name: `restores-${uuidv7().slice(-6)}`,
          scopes: environments.map(scope),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
        fixture.password,
        {},
      );
      return fixture
        .http()
        .post(`${fixture.environment}/backups/${backup.id}/restore`)
        .set('Authorization', `Bearer ${token.expose()}`)
        .send({ name: 'orders-copy', environmentId: staging.id });
    };
    expect((await restoreWith(staging.id)).status).toBe(403);
    expect((await restoreWith(environmentId)).status).toBe(403);
    expect((await restoreWith(environmentId, staging.id)).status).toBe(201);
  });
});
