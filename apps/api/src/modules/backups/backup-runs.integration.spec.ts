import { create } from '@bufbuild/protobuf';
import {
  type ActionRequest,
  ActionUpdateSchema,
  DatabaseEngine,
  OperationState,
} from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { runningDatabase, storedTarget } from '../../testing/backed-up-database';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';
import { TransferSigning, VALID_FOR_SECONDS } from '../fleet/application/transfer-signing';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';
import { ExternalOperations } from '../operations/application/external-operations';

import { BackupRuns } from './application/backup-runs';
import { BACKUP_STORAGE } from './application/ports';
import { SERVER_PATIENCE_MS, SIGNED_FOR_MS } from './domain/backup-plan';

const MiB = 2 ** 20;
const MINUTE = 60_000;
const RECIPIENT = `age1pq1${'q'.repeat(1952)}`;
const STORAGE_SECRET = 'sk_test_fake_backup_secret';
const SHA256 = 'b'.repeat(64);
const SENT = [16 * MiB, 5];

type Dump = Extract<ActionRequest['action'], { case: 'dumpDatabase' }>['value'];
interface Shown {
  readonly id: string;
  readonly state: string;
  readonly attempt: number;
  readonly failure: { readonly reason: string } | null;
  readonly retryAt: string | null;
  readonly sizeBytes: number | null;
  readonly sha256: string | null;
  readonly destination: { readonly objectKey: string };
}

/**
 * The runs of a backup (ADR 0038, M5.2d) against PostgreSQL with the restricted runtime role, the
 * server and the storage played here. The control plane is killed at every one of its steps.
 */
describe('the runs of a backup with PostgreSQL', () => {
  const storage = new MemoryBackupStorage();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let databaseId: string;
  let path: string;
  /** The time of the control plane: each test starts now, and moves it on. */
  let now: number;

  // The control plane's power: cut once this many of its steps were taken, and nothing works then.
  let steps = Infinity;
  let taken = 0;
  let dead = false;
  const alive = () => {
    if (dead) throw new Error('the control plane was killed');
  };
  const step = () => {
    if (!dead && taken++ >= steps) dead = true;
    alive();
  };

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: BACKUP_STORAGE, value: storage }]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    databaseId = await runningDatabase(fixture, admin);
    nodeId = (await admin.query<{ id: string }>('SELECT id FROM nodes')).rows[0].id;
    // It never goes away, whatever the time of a test.
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() + interval '30 days'");
    await storedTarget(fixture);
    path = `${fixture.environment}/databases/${databaseId}/backups`;
    // Every step: a transaction about to commit, then committed, and a call to the storage that had
    // its effect. Between one and the next, there is nothing to lose.
    const { database } = fixture;
    const real = database.runTenant.bind(database);
    database.runTenant = async (organizationId, work) => {
      if (database.inTransaction()) return real(organizationId, work);
      alive();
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
    now = Date.now();
    restart();
    storage.around = (_call, when) => {
      if (when === 'after') step();
      else alive();
    };
    storage.unfinished.clear();
    storage.archives.clear();
    await fixture.prisma.identityThrottle.deleteMany();
    // Each test has the database to itself, whatever the last one left.
    await admin.query("UPDATE databases SET state = 'running'");
    await admin.query(
      `UPDATE backups SET state = 'failed', failure = 'backup_failed', retry_at = NULL,
         ended_at = now() WHERE ended_at IS NULL`,
    );
    await admin.query("UPDATE agent_actions SET state = 'failed' WHERE completed_at IS NULL");
  });

  function restart(): void {
    steps = Infinity;
    taken = 0;
    dead = false;
  }
  const tenant = <T>(work: () => Promise<T>) =>
    fixture.database.runTenant(fixture.organizationId, work);
  const clock = () => new Date(now);
  const run = (id: string) => fixture.app.get(BackupRuns).run(fixture.organizationId, id, clock);
  const read = async (id: string) => (await fixture.get(`${path}/${id}`).expect(200)).body as Shown;
  const ask = async () => ((await fixture.post(path, 'owner', {}).expect(201)).body as Shown).id;
  const identity = () => ({ organizationId: fixture.organizationId, nodeId, serial: '' });

  /** Whether the server is told to give that action up. */
  const givenUp = async (actionId: string) =>
    (await fixture.app.get(AgentActions).givenUp(identity(), new Set([actionId]))).length > 0;

  /** The address of a part, as the server asks for it: null when the control plane gives none. */
  async function signed(actionId: string): Promise<URL | null> {
    const answer = await fixture.app
      .get(TransferSigning)
      .sign(identity(), { actionId, firstPart: 1, count: 2 }, clock());
    if (!answer) return null;
    expect(answer.parts.map(({ number }) => number)).toEqual([1, 2]);
    return new URL(answer.parts[0].url.expose());
  }
  /** Plays the server: copies what it is asked to, or fails with `error`. Returns what it got. */
  async function serve(error?: string, sizes = SENT): Promise<Dump[]> {
    const actions = fixture.app.get(AgentActions);
    const dumps: Dump[] = [];
    for (const request of await actions.deliverable(identity(), new Set(), clock())) {
      if (request.action.case !== 'dumpDatabase') throw new Error('not a backup');
      dumps.push(request.action.value);
      const url = await signed(request.actionId);
      if (url) storage.write(url.searchParams.get('uploadId') ?? '', ...sizes);
      const failure = error ?? (url ? undefined : REFUSED_PARTS);
      await actions.record(
        identity(),
        create(ActionUpdateSchema, {
          actionId: request.actionId,
          ...(failure
            ? { state: OperationState.COMPENSATED, error: failure }
            : {
                state: OperationState.SUCCEEDED,
                result: {
                  result: {
                    case: 'transfer',
                    value: {
                      sizeBytes: BigInt(SENT.reduce((total, size) => total + size)),
                      sha256: SHA256,
                      parts: SENT.length,
                      tables: 42,
                    },
                  },
                },
              }),
        }),
        clock(),
      );
    }
    return dumps;
  }
  /** What recovery does, later: the operations that were left unfinished. */
  async function recover(): Promise<void> {
    for (let sweep = 0; sweep < 3; sweep++) {
      now += 31 * MINUTE;
      const { left } = await fixture.app
        .get(ExternalOperations)
        .sweep(fixture.organizationId, clock);
      if (!left) return;
    }
    throw new Error('an operation never ended');
  }
  const audited = async (id: string) =>
    (
      await admin.query<{ action: string }>(
        "SELECT action FROM audit_events WHERE metadata->>'backupId' = $1 ORDER BY id",
        [id],
      )
    ).rows.map(({ action }) => action);

  it('backs a database up: an upload, a copy, an archive, each audited once', async () => {
    const id = await ask();
    expect(await read(id)).toMatchObject({ state: 'starting', attempt: 1, failure: null });
    expect(await run(id)).toBe(15);
    expect(await read(id)).toMatchObject({ state: 'copying' });
    const [dump] = await serve();
    expect(dump).toMatchObject({
      containerId: `sk-db-${databaseId.slice(-12)}`,
      database: 'app',
      s3Target: {
        endpointHost: 's3.example.com',
        recipient: RECIPIENT,
        partSizeBytes: BigInt(16 * MiB),
        // Nothing that opens anything: the agent asks for addresses, and never gets the identity.
        identity: '',
        presignedUrl: '',
        encryptionKeyRef: '',
      },
    });
    const target = dump.s3Target;
    expect(target?.firstLine).toMatch(
      new RegExp(`^shipkeep-backup 1 ${id} postgresql-18 [0-9a-f]{64}$`),
    );
    expect(await run(id)).toBeUndefined();
    const ended = await read(id);
    expect(ended).toMatchObject({
      state: 'succeeded',
      failure: null,
      sizeBytes: 16 * MiB + 5,
      sha256: SHA256,
      destination: { objectKey: target?.objectKey, bucket: 'acme-backups' },
    });
    expect([...storage.archives]).toEqual([[target?.objectKey, 16 * MiB + 5]]);
    expect(storage.unfinished.size).toBe(0);
    // What a restore test compares with, when a schedule asks for one: no schedule made this backup.
    const { rows } = await admin.query('SELECT tables FROM backups WHERE id = $1', [id]);
    expect(rows).toEqual([{ tables: '42' }]);
    expect(await testsWaiting()).toEqual([]);
    expect(await audited(id)).toEqual([
      'database.backup_requested',
      'backup.upload_started',
      'backup.upload_completed',
      'database.backup_succeeded',
    ]);
  });

  const testsWaiting = async () =>
    (
      await admin.query<{ id: string }>(
        `SELECT data->>'backupId' AS id FROM shipkeep_jobs.job
         WHERE name = 'backup-run' AND state = 'created' AND data->>'test' = 'true'`,
      )
    ).rows.map(({ id }) => id);

  it('has its restore test looked at when a schedule asked for it, with its success', async () => {
    await fixture
      .post(`${fixture.environment}/databases/${databaseId}/backup-schedule`, 'owner', {
        cron: '0 3 * * *',
        restoreTests: true,
      })
      .expect(204);
    const id = await ask();
    await admin.query(
      'UPDATE backups SET scheduled = true, schedule_id = (SELECT id FROM backup_schedules) WHERE id = $1',
      [id],
    );
    await run(id);
    expect(await testsWaiting()).toEqual([]);
    await serve();
    expect(await run(id)).toBeUndefined();
    expect(await testsWaiting()).toEqual([id]);
    await admin.query('DELETE FROM backup_schedules');
    await admin.query("DELETE FROM shipkeep_jobs.job WHERE data->>'test' = 'true'");
  });

  it('gives the server of Redis the password of its administrator, until the copy ended', async () => {
    const facts = {
      architecture: 'amd64',
      cpu_count: 4,
      memory_bytes: 2 ** 33,
      disk_free_bytes: 2 ** 37,
      agent_version: '0.1.0',
    };
    await admin.query('UPDATE nodes SET facts = facts || $1::jsonb', [JSON.stringify(facts)]);
    const made = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'cache-db',
        engine: 'redis',
        cpuMillis: 100,
        memoryBytes: 2 ** 29,
      })
      .expect(201);
    const { id: cache } = made.body as { id: string };
    await admin.query("UPDATE agent_actions SET state = 'failed' WHERE completed_at IS NULL");
    await admin.query("UPDATE databases SET state = 'running'");
    const of = async (database: string) => {
      const asked = await fixture
        .post(`${fixture.environment}/databases/${database}/backups`, 'owner', {})
        .expect(201);
      const { id } = asked.body as { id: string };
      await run(id);
      const [dump] = await serve();
      const { rows } = await admin.query<{ key: string }>(
        `SELECT a.idempotency_key AS key FROM agent_actions a
         JOIN backups b ON b.action_id = a.id WHERE b.id = $1`,
        [id],
      );
      const kept = await tenant(() =>
        fixture.app
          .get<AgentActionStore>(AGENT_ACTION_STORE, { strict: false })
          .findByKey(fixture.organizationId, nodeId, rows[0].key),
      );
      await run(id);
      return { dump, kept: Buffer.from(kept?.payload ?? []).toString('latin1') };
    };
    const { dump, kept } = await of(cache);
    expect(dump.engine).toBe(DatabaseEngine.REDIS);
    expect(dump.administratorPassword).toMatch(/^[0-9A-Za-z]{43}$/);
    expect(kept).toContain('cache-db');
    expect(kept).not.toContain(dump.administratorPassword);
    expect((await of(databaseId)).dump.administratorPassword).toBe('');
    await admin.query("UPDATE databases SET state = 'stopped' WHERE id = $1", [cache]);
  });

  it('keeps its random bytes encrypted, and no secret or address in what it records', async () => {
    const id = await ask();
    await run(id);
    const [dump] = await serve();
    await run(id);
    const bytes = dump.s3Target?.firstLine.split(' ').at(-1) ?? '';
    expect(bytes).toHaveLength(64);
    const { rows } = await admin.query<{ text: string }>(
      `SELECT to_jsonb(b)::text AS text FROM backups b
       UNION ALL SELECT to_jsonb(o)::text FROM external_operations o
       UNION ALL SELECT to_jsonb(e)::text FROM audit_events e
       UNION ALL SELECT to_jsonb(a)::text FROM agent_actions a
       UNION ALL SELECT to_jsonb(j)::text FROM shipkeep_jobs.job j`,
    );
    expect(rows.length).toBeGreaterThan(10);
    const kept = rows.map(({ text }) => text).join('\n');
    expect(kept).not.toContain(bytes);
    expect(kept).not.toContain(Buffer.from(bytes, 'hex').toString('base64'));
    expect(kept).not.toMatch(/X-Amz|uploadId=|AGE-SECRET-KEY/);
    expect(kept).not.toContain(STORAGE_SECRET);
    // Nor once decrypted from the queue of its server, where the copy has ended.
    const action = await tenant(() =>
      fixture.app
        .get<AgentActionStore>(AGENT_ACTION_STORE)
        .findByKey(fixture.organizationId, nodeId, `bk:${id}:1`),
    );
    expect(Buffer.from(action?.payload ?? []).toString('latin1')).not.toContain(bytes);
  });

  it('starts again from the beginning when that may help, under another key', async () => {
    const id = await ask();
    const keys = new Set<string>();
    const lines = new Set<string>();
    for (const [index, wait] of [1, 5, 15].entries()) {
      await run(id);
      const [dump] = await serve('the agent stopped during the backup or the restore');
      keys.add(dump.s3Target?.objectKey ?? '');
      lines.add(dump.s3Target?.firstLine ?? '');
      expect(await run(id)).toBe(wait * 60);
      expect(await read(id)).toMatchObject({
        state: 'waiting',
        attempt: index + 1,
        failure: { reason: 'copy_interrupted' },
        retryAt: new Date(now + wait * MINUTE).toISOString(),
      });
      // What the attempt left is gone before the next one starts.
      expect(storage.unfinished.size).toBe(0);
      now += wait * MINUTE;
    }
    await run(id);
    await serve('the agent stopped during the backup or the restore');
    expect(await run(id)).toBeUndefined();
    expect(await read(id)).toMatchObject({
      state: 'failed',
      attempt: 4,
      failure: { reason: 'copy_interrupted' },
      retryAt: null,
    });
    expect(keys.size).toBe(3);
    expect(lines.size).toBe(1);
    expect(storage.unfinished.size + storage.archives.size).toBe(0);
    expect((await audited(id)).filter((action) => action.startsWith('database.'))).toEqual([
      'database.backup_requested',
      ...Array<string>(3).fill('database.backup_attempt_failed'),
      'database.backup_failed',
    ]);
  });

  it('fails at once for what would go the same way, with its reason', async () => {
    const id = await ask();
    await run(id);
    await serve('no space in the bucket');
    expect(await run(id)).toBeUndefined();
    expect(await read(id)).toMatchObject({ state: 'failed', failure: { reason: 'storage_full' } });
    expect(storage.unfinished.size).toBe(0);
    const [event] = await auditLog().findMany({
      where: { action: 'database.backup_failed' },
      orderBy: { id: 'desc' },
      take: 1,
    });
    expect(event.metadata).toMatchObject({ backupId: id, reason: 'storage_full' });

    // Refused before anything was copied.
    storage.fail('storage_refused', 'start');
    const refused = await ask();
    expect(await run(refused)).toBeUndefined();
    expect(await read(refused)).toMatchObject({ failure: { reason: 'storage_refused' } });
    expect(await serve()).toEqual([]);
  });

  it('never completes what the bucket does not hold whole', async () => {
    const id = await ask();
    await run(id);
    await serve(undefined, [16 * MiB, 4]);
    expect(await run(id)).toBe(60);
    expect(await read(id)).toMatchObject({
      state: 'waiting',
      failure: { reason: 'archive_mismatch' },
    });
    expect(storage.archives.size + storage.unfinished.size).toBe(0);
  });

  it('ends as cancelled, whatever its server then answers', async () => {
    const id = await ask();
    await run(id);
    const [{ actionId }] = await fixture.app
      .get(AgentActions)
      .deliverable(identity(), new Set(), clock());
    expect(await signed(actionId)).not.toBeNull();
    const asked = await fixture.post(`${path}/${id}/cancel`, 'owner', {}).expect(200);
    expect(asked.body).toMatchObject({ state: 'cancelling' });
    // Its server is told to stop, once however often it is asked, and gets no address any more.
    expect(await givenUp(actionId)).toBe(true);
    await fixture.post(`${path}/${id}/cancel`, 'owner', {}).expect(200);
    const events = await auditLog().findMany({
      where: { action: 'database.backup_cancel_requested' },
    });
    expect(events.filter(({ metadata }) => JSON.stringify(metadata).includes(id))).toHaveLength(1);
    expect(await signed(actionId)).toBeNull();
    // It is over when the server has stopped, and not before.
    expect(await run(id)).toBe(15);
    expect(await read(id)).toMatchObject({ state: 'cancelling' });
    await serve();
    expect(await run(id)).toBeUndefined();
    expect(await read(id)).toMatchObject({ state: 'cancelled', failure: null });
    expect(await givenUp(actionId)).toBe(false);
    expect(storage.unfinished.size).toBe(0);
    const again = await fixture.post(`${path}/${id}/cancel`, 'owner', {}).expect(409);
    expect(again.body).toMatchObject({ code: 'backup_ended' });
  });

  it('ends as cancelled before its server was asked, and once it had sent everything', async () => {
    const early = await ask();
    await fixture.post(`${path}/${early}/cancel`, 'owner', {}).expect(200);
    expect(await run(early)).toBeUndefined();
    expect(await read(early)).toMatchObject({ state: 'cancelled', failure: null });
    expect(await serve()).toEqual([]);

    // The archive is whole, and nobody has looked at it yet.
    const late = await ask();
    await run(late);
    expect(await serve()).toHaveLength(1);
    await fixture.post(`${path}/${late}/cancel`, 'owner', {}).expect(200);
    expect(await run(late)).toBeUndefined();
    expect(await read(late)).toMatchObject({ state: 'cancelled', failure: null });
    expect(storage.archives.size + storage.unfinished.size).toBe(0);
  });

  it('keeps why its last attempt failed when it is given up before the next one', async () => {
    const id = await ask();
    await run(id);
    await serve('the storage does not answer');
    await run(id);
    await fixture.post(`${path}/${id}/cancel`, 'owner', {}).expect(200);
    expect(await run(id)).toBeUndefined();
    expect(await read(id)).toMatchObject({
      state: 'cancelled',
      failure: { reason: 'storage_unreachable' },
      retryAt: null,
    });
  });

  it('ends as cancelled without its server, once its addresses lapsed', async () => {
    expect(SIGNED_FOR_MS).toBe(VALID_FOR_SECONDS * 1000);
    const id = await ask();
    await run(id);
    await fixture.post(`${path}/${id}/cancel`, 'owner', {}).expect(200);
    now += SIGNED_FOR_MS - MINUTE;
    expect(await run(id)).toBe(15);
    now += 2 * MINUTE;
    expect(await run(id)).toBeUndefined();
    expect(await read(id)).toMatchObject({ state: 'cancelled' });
    expect(storage.unfinished.size).toBe(0);
    // It comes back, and finds nobody to copy for.
    expect((await serve()).length).toBe(1);
    expect(await read(id)).toMatchObject({ state: 'cancelled' });
  });

  it('gives up on a server that went away, and on one that was removed', async () => {
    const away = await ask();
    await run(away);
    await admin.query('UPDATE nodes SET last_heartbeat_at = $1', [new Date(now)]);
    now += SERVER_PATIENCE_MS - MINUTE;
    expect(await run(away)).toBe(15);
    now += 2 * MINUTE;
    expect(await run(away)).toBeUndefined();
    expect(await read(away)).toMatchObject({
      state: 'failed',
      failure: { reason: 'server_unreachable' },
    });
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() + interval '30 days'");
    await serve();

    const removed = await ask();
    await run(removed);
    await admin.query("UPDATE nodes SET status = 'removed'");
    expect(await run(removed)).toBeUndefined();
    await admin.query("UPDATE nodes SET status = 'ready'");
    expect(await read(removed)).toMatchObject({ failure: { reason: 'server_unreachable' } });
    await serve();
  });

  it('goes on through a rotation of the password, also to its next attempt', async () => {
    await admin.query("UPDATE databases SET state = 'rotating'");
    const id = await ask();
    await run(id);
    await serve('the storage does not answer');
    await run(id);
    now += MINUTE;
    await run(id);
    await serve();
    expect(await run(id)).toBeUndefined();
    expect(await read(id)).toMatchObject({ state: 'succeeded', attempt: 2, failure: null });
  });

  it('does not start again for a database that was stopped meanwhile', async () => {
    const id = await ask();
    await run(id);
    await serve('the storage does not answer');
    await run(id);
    await admin.query("UPDATE databases SET state = 'stopped'");
    now += MINUTE;
    expect(await run(id)).toBeUndefined();
    expect(await read(id)).toMatchObject({
      state: 'failed',
      attempt: 1,
      failure: { reason: 'database_stopped' },
    });
  });

  it('goes on once asked for, while its organization is suspended', async () => {
    const id = await ask();
    await admin.query(
      "UPDATE organizations SET suspension_reason = 'abuse', suspended_at = now() WHERE id = $1",
      [fixture.organizationId],
    );
    try {
      await run(id);
      expect(await serve()).toHaveLength(1);
      expect(await run(id)).toBeUndefined();
    } finally {
      await admin.query(
        'UPDATE organizations SET suspension_reason = NULL, suspended_at = NULL WHERE id = $1',
        [fixture.organizationId],
      );
    }
    expect(await read(id)).toMatchObject({ state: 'succeeded' });
  });

  it('gives its server an address for its own copy alone', async () => {
    const id = await ask();
    await run(id);
    const [{ actionId }] = await fixture.app
      .get(AgentActions)
      .deliverable(identity(), new Set(), clock());
    const url = await signed(actionId);
    expect(url?.pathname).toBe(`/acme-backups/${(await read(id)).destination.objectKey}`);
    await serve();
    // It ended: the same question has no answer.
    expect(await signed(actionId)).toBeNull();
    await run(id);
  });

  it('ends the same way wherever the control plane is killed, and leaves nothing behind', async () => {
    /**
     * A backup whose first attempt fails, and the second one with `last`, through a kill after `at`
     * steps. Returns how many there were, and how many before its server's last answer.
     */
    const through = async (at: number, last?: string): Promise<[number, number]> => {
      now = Date.now();
      storage.archives.clear();
      const id = await ask();
      restart();
      steps = at;
      let total = 0;
      let kills = 0;
      let served = 0;
      let before = 0;
      for (let round = 0; ; round++) {
        if (round > 40) throw new Error(`never ends when killed after ${String(at)} steps`);
        const seconds = await run(id).catch((error: unknown) => {
          if (!dead) throw error;
        });
        total += taken;
        if (dead) {
          kills++;
          restart();
          // As long as the operation it was making is held for it.
          now += 31 * MINUTE;
          continue;
        }
        const left = steps - taken;
        restart();
        if (seconds === undefined) break;
        // The server works without the control plane's steps being counted.
        if (
          (await serve(served ? last : 'the agent stopped during the backup or the restore')).length
        )
          [served, before] = [served + 1, total];
        else now += seconds * 1000;
        restart();
        steps = left;
      }
      restart();
      await recover();
      expect(served, String(at)).toBe(2);
      expect(kills).toBeLessThanOrEqual(1);
      const ended = await read(id);
      const archives = [...storage.archives];
      expect(storage.unfinished.size, String(at)).toBe(0);
      expect(ended, String(at)).toMatchObject({ state: last ? 'failed' : 'succeeded', attempt: 2 });
      expect(archives, String(at)).toEqual(
        last ? [] : [[ended.destination.objectKey, 16 * MiB + 5]],
      );
      const audit = await audited(id);
      expect([...audit].sort(), String(at)).toEqual(
        [
          'database.backup_requested',
          'backup.upload_started',
          'database.backup_attempt_failed',
          'backup.upload_removed',
          'backup.upload_started',
          ...(last
            ? ['database.backup_failed', 'backup.upload_removed']
            : ['backup.upload_completed', 'database.backup_succeeded']),
        ].sort(),
      );
      return [total, before];
    };
    for (const last of [undefined, 'the storage refused the backup']) {
      const [total, before] = await through(Infinity, last);
      expect(before).toBeGreaterThan(20);
      // Both go the same way until their server's last answer.
      for (let at = last ? before : 0; at < total; at++) await through(at, last);
    }
  }, 600_000);
});

const REFUSED_PARTS = "the control plane refused the backup's parts, or signed other ones";
