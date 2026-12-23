import { create } from '@bufbuild/protobuf';
import { HelloSchema } from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { storedBackup, storedTarget } from '../../testing/backed-up-database';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { MemoryServers } from '../../testing/memory-servers';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { agentEngine } from '../data/application/database-actions';
import { DatabaseRuns } from '../data/application/database-runs';
import { NodeHellos } from '../fleet/application/node-hellos';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';
import { TransferSigning } from '../fleet/application/transfer-signing';
import type { StoredPart } from './domain/backup-upload';

import { BackupRemovals } from './application/backup-removals';
import { BACKUP_STORAGE, BACKUP_STORE, type BackupStore } from './application/ports';
import { RestoreTests } from './application/restore-tests';
import type { DatabaseBackup } from './domain/backup';

const GiB = 2 ** 30;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LIVE = 'what the database holds';
const BACKUP = 'what the backup holds';
const STEPS = ['probe', 'pull', 'volume', 'create', 'start', 'configure', 'restore'];
const CLEARING = ['stop', 'remove', 'erase'];
const REFUSED = 'action failed';

interface Test {
  readonly backupId: string;
  readonly state: string;
  readonly reason: string | null;
  readonly message: string | null;
  readonly expectedTables: number | null;
  readonly foundTables: number | null;
  readonly clearing: boolean;
  readonly endedAt: string | null;
}
interface Tests {
  readonly enabled: boolean;
  readonly level: string;
  readonly lastPassedAt: string | null;
  readonly nextAt: string | null;
  readonly last: Test | null;
}

/**
 * Restore tests (ADR 0038, section 7, M5.3e) with PostgreSQL and the restricted runtime role, on
 * servers in memory. Whatever fails, and wherever the control plane is killed, nothing of a test is
 * left on the server, and the database it comes from was never touched.
 */
describe('the restore tests of backups', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let servers: MemoryServers;
  let edge: string;
  let targetId: string;
  let databaseId: string;
  let scheduleId: string;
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
    fixture = await tenantHttpFixture([
      { token: BACKUP_STORAGE, value: new MemoryBackupStorage() },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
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
    await fixture.prisma.identityThrottle.deleteMany();
    await begin();
  });

  /** A server of its own with a running database, whose schedule tests its backups. */
  async function begin(restoreTests = true): Promise<void> {
    await admin.query("UPDATE agent_actions SET state = 'failed' WHERE completed_at IS NULL");
    await admin.query("UPDATE databases SET state = 'deleting', failure = NULL");
    for (const table of [
      'restore_tests',
      'database_logins',
      'allocations',
      'volumes',
      'backups',
      'backup_schedules',
      'databases',
      'backup_targets',
    ])
      await admin.query(`DELETE FROM ${table}`);
    edge = await enrollTestNode(fixture, {
      name: `edge-${uuidv7().slice(-12)}`,
      facts: {
        hostname: 'edge',
        architecture: 'amd64',
        cpu_count: 4,
        memory_bytes: 8 * GiB,
        disk_free_bytes: 100 * GiB,
        agent_version: '0.1.0',
      },
    });
    await connected(30 * DAY);
    servers = new MemoryServers(fixture, clock, BACKUP);
    targetId = await storedTarget(fixture);
    const body = { name: 'orders-db', engine: 'postgresql', serverId: edge };
    const made = await fixture.post(`${fixture.environment}/databases`, 'owner', body).expect(201);
    databaseId = (made.body as { id: string }).id;
    const runs = fixture.app.get(DatabaseRuns);
    while ((await runs.run(fixture.organizationId, databaseId, clock)) === 'wait')
      await servers.serve(edge);
    for (const name of servers.held(edge).keys()) servers.held(edge).set(name, LIVE);
    servers.asked.length = 0;
    await schedule({ restoreTests }).expect(204);
    const { rows } = await admin.query<{ id: string }>('SELECT id FROM backup_schedules');
    scheduleId = rows[0].id;
  }
  const clock = () => new Date(now);
  const database = () => `${fixture.environment}/databases/${databaseId}`;
  const schedule = (body: object) =>
    fixture.post(`${database()}/backup-schedule`, 'owner', { cron: '0 3 * * *', ...body });
  /** When the server was last heard of, from now. */
  const connected = (ms: number) =>
    admin.query('UPDATE nodes SET last_heartbeat_at = $2 WHERE id = $1', [
      edge,
      new Date(now + ms),
    ]);
  const facts = (changes: object) =>
    admin.query('UPDATE nodes SET facts = facts || $2::jsonb WHERE id = $1', [
      edge,
      JSON.stringify(changes),
    ]);
  /** A good backup of the schedule, made now. */
  const backedUp = (changes: Partial<DatabaseBackup> = {}) => {
    const at = clock();
    const made = {
      createdAt: at,
      updatedAt: at,
      endedAt: at,
      databaseId,
      scheduled: true,
      scheduleId,
    };
    return storedBackup(fixture, targetId, { ...made, ...changes });
  };
  const run = ({ id }: Pick<DatabaseBackup, 'id'>) =>
    fixture.app.get(RestoreTests).run(fixture.organizationId, id, clock);
  const shown = async () => {
    const { body } = await fixture.get(database()).expect(200);
    return (body as { backup: { restoreTests: Tests } }).backup.restoreTests;
  };
  const tested = async ({ id }: Pick<DatabaseBackup, 'id'>) =>
    (
      (await fixture.get(`${database()}/backups/${id}`).expect(200)).body as {
        restoreTest: Test | null;
      }
    ).restoreTest;
  /** The steps the server was asked, by their keys. */
  const asked = () => servers.asked.map(({ key }) => key.replace(/^rt:[^:]+:/, ''));
  /** Runs a test to its end, its server answering and the time passing. */
  async function play(backup: Pick<DatabaseBackup, 'id'>): Promise<void> {
    for (let round = 0; round < 80; round++) {
      const seconds = await run(backup);
      if (seconds === undefined) return;
      const before = servers.asked.length;
      await servers.serve(edge);
      if (servers.asked.length === before) now += seconds * 1000;
    }
    throw new Error('the test never ends');
  }
  /** The database as it was, and nothing beside it. */
  function untouched(what = ''): void {
    expect(servers.containers.get(edge)?.size, what).toBe(1);
    expect([...servers.held(edge).values()], what).toEqual([LIVE]);
    expect(servers.serving('orders-db'), what).toEqual([{ nodeId: edge, holds: LIVE }]);
  }
  const audited = async ({ id }: Pick<DatabaseBackup, 'id'>) =>
    (
      await auditLog().findMany({
        where: { action: { startsWith: 'database.restore_test_' } },
        orderBy: { id: 'asc' },
      })
    )
      .map(({ action, actorId, metadata }) => ({ action, actorId, ...(metadata as object) }))
      .filter((event) => (event as { backupId?: string }).backupId === id);
  const actions = async (event: Pick<DatabaseBackup, 'id'>) =>
    (await audited(event)).map(({ action }) => action.replace('database.restore_test_', ''));

  it('restores the backup apart, counts its tables, and leaves nothing', async () => {
    const backup = await backedUp();
    expect(await tested(backup)).toBeNull();
    await play(backup);
    expect(asked()).toEqual([...STEPS, ...CLEARING]);
    untouched();
    expect(await tested(backup)).toEqual({
      backupId: backup.id,
      state: 'passed',
      reason: null,
      message: null,
      expectedTables: 12,
      foundTables: 12,
      clearing: false,
      startedAt: expect.any(String) as string,
      endedAt: expect.any(String) as string,
    });
    const tests = await shown();
    expect(tests).toMatchObject({ enabled: true, level: 'current', last: { state: 'passed' } });
    expect(tests.lastPassedAt).toBe(tests.last?.endedAt);
    // In a week, and the page is told.
    expect(Math.abs(Date.parse(tests.nextAt ?? '') - now - 7 * DAY)).toBeLessThan(DAY);
    expect(await actions(backup)).toEqual(['started', 'passed', 'cleared']);
    expect((await audited(backup)).at(1)).toMatchObject({
      actorId: null,
      databaseId,
      name: 'orders-db',
      nodeId: edge,
      expectedTables: 12,
      foundTables: 12,
    });
    // It was nowhere a person looks for what the environment has.
    const { body } = await fixture.get(`${fixture.environment}/volumes`).expect(200);
    expect((body as { items: unknown[] }).items).toHaveLength(1);
    // Run again, whatever woke it: it is over.
    expect(await run(backup)).toBeUndefined();
    expect(servers.asked).toHaveLength(STEPS.length + CLEARING.length);
  });

  it('gives its container no network, its own small room, and a password nobody keeps', async () => {
    await admin.query('UPDATE volumes SET used_bytes = $1, measured_at = now()', [2 * GiB]);
    const backup = await backedUp({ cpuMillis: 4000, memoryBytes: 6 * GiB, diskBytes: 50 * GiB });
    await play(backup);
    const spec = servers.asked.flatMap(({ action }) =>
      action.case === 'createContainer' ? (action.value.spec ?? []) : [],
    )[0];
    expect(spec).toMatchObject({
      scratch: true,
      network: '',
      networkAliases: [],
      ports: [],
      resources: { cpuMillis: 1000, memoryBytes: BigInt(GiB) },
    });
    const { rows } = await admin.query<{ disk_bytes: string }>(
      'SELECT disk_bytes FROM restore_tests',
    );
    expect(rows).toEqual([{ disk_bytes: String(3 * GiB) }]);
    const password = servers.asked.flatMap(({ action }) =>
      action.case === 'configureDatabase' ? action.value.logins.map((login) => login.password) : [],
    )[0];
    expect(password.length).toBeGreaterThan(20);
    for (const step of ['configure', 'restore']) {
      const kept = await fixture.database.runTenant(fixture.organizationId, () =>
        fixture.app
          .get<AgentActionStore>(AGENT_ACTION_STORE, { strict: false })
          .findByKey(fixture.organizationId, edge, `rt:${backup.id}:${step}`),
      );
      const text = Buffer.from(kept?.payload ?? []).toString('latin1');
      expect(text).toContain('sk-test-');
      for (const secret of [password, 'AGE-SECRET-KEY', 'c'.repeat(64)])
        expect(text.includes(secret), step).toBe(false);
    }
  });

  it('restores MySQL under the very login it made, which no other test has', async () => {
    const passwords = new Set<string>();
    for (const [engine, major] of [
      ['mysql', '8.4'],
      ['mariadb', '11.8'],
    ]) {
      await begin();
      const backup = await backedUp({ engine, major });
      await play(backup);
      expect(await tested(backup), engine).toMatchObject({ state: 'passed', foundTables: 12 });
      const made = servers.asked.flatMap(({ action }) =>
        action.case === 'configureDatabase' ? [action.value] : [],
      );
      const restored = servers.asked.flatMap(({ action }) =>
        action.case === 'restoreDatabase' ? [action.value] : [],
      );
      expect([made.length, restored.length]).toEqual([1, 1]);
      expect([made[0].engine, restored[0].engine]).toEqual(Array(2).fill(agentEngine(engine)));
      const [{ name, password }] = made[0].logins;
      expect(restored[0].login).toMatchObject({ name, password });
      passwords.add(password);
      untouched(engine);
    }
    expect(passwords.size).toBe(2);
  });

  it('loads Redis as an administrator of its own, with all the memory that its data had', async () => {
    const backup = await backedUp({
      engine: 'redis',
      major: '8.2',
      memoryBytes: 3 * GiB,
      tables: null,
    });
    await play(backup);
    // Nothing to compare with: the number that came back is shown, and no other.
    expect(await tested(backup)).toMatchObject({
      state: 'passed',
      expectedTables: null,
      foundTables: 12,
    });
    const passwords = servers.asked.flatMap(({ action }) => {
      if (action.case === 'configureDatabase')
        return [action.value.administratorPassword, action.value.logins[0]?.password];
      return action.case === 'restoreDatabase' ? [action.value.administratorPassword] : [];
    });
    expect(passwords[0]).toMatch(/^[0-9A-Za-z]{43}$/);
    expect(passwords[1]).not.toBe(passwords[0]);
    expect(passwords[2]).toBe(passwords[0]);
    const spec = servers.asked.flatMap(({ action }) =>
      action.case === 'createContainer' ? (action.value.spec ?? []) : [],
    )[0];
    expect(spec.resources?.memoryBytes).toBe(BigInt(3 * GiB));
    untouched();
  });

  it('leaves nothing, whatever step fails and however often its removal is refused', async () => {
    for (const name of [...STEPS, ...CLEARING]) {
      await begin();
      const backup = await backedUp();
      let refusals = 0;
      servers.refuse = (_action, key) =>
        key.includes(`:${name}`) && refusals++ < 3 ? REFUSED : undefined;
      await play(backup);
      const clearing = CLEARING.includes(name);
      untouched(name);
      expect(await tested(backup), name).toMatchObject({
        state: clearing ? 'passed' : 'skipped',
        reason: clearing ? null : name === 'pull' ? 'image_not_pulled' : 'not_run',
        clearing: false,
      });
      const [, , last] = await actions(backup);
      expect(last, name).toBe(name === 'probe' || name === 'pull' ? undefined : 'cleared');
    }
  }, 60_000);

  it('leaves nothing wherever the control plane was killed, and asks nothing twice', async () => {
    // Killed again and again, every few transactions, from another one each time: together, the runs
    // are killed everywhere.
    const EVERY = 5;
    for (let first = 0; first < EVERY; first++) {
      await begin();
      const backup = await backedUp();
      power();
      steps = first;
      let kills = 0;
      for (let round = 0; ; round++) {
        if (round > 300) throw new Error('the test never ends');
        try {
          if ((await run(backup)) === undefined && !dead) break;
          await servers.serve(edge);
        } catch (error: unknown) {
          if (!dead) throw error;
          kills++;
          power();
          steps = EVERY;
        }
      }
      power();
      expect(kills).toBeGreaterThan(5);
      untouched(`first killed after ${String(first)}`);
      expect(asked()).toEqual([...STEPS, ...CLEARING]);
      expect(await tested(backup)).toMatchObject({ state: 'passed', clearing: false });
      expect(await actions(backup)).toEqual(['started', 'passed', 'cleared']);
    }
  }, 120_000);

  it('clears what it left once a server that went away is back', async () => {
    for (const lost of STEPS.slice(2)) {
      await begin();
      const backup = await backedUp();
      // It does what it was asked, and nobody hears of it.
      servers.refuse = (_action, key) => {
        if (key.endsWith(`:${lost}`)) servers.away.add(edge);
        return undefined;
      };
      while (!servers.away.has(edge)) {
        await run(backup);
        await servers.serve(edge);
      }
      // Its answer to that one step is taken back.
      await admin.query(
        `UPDATE agent_actions SET state = 'running', completed_at = NULL
         WHERE idempotency_key LIKE 'rt:' || $1 || ':' || $2`,
        [backup.id, lost],
      );
      await connected(0);
      now += 61 * MINUTE;
      const again = await run(backup);
      expect(await tested(backup), lost).toMatchObject({
        state: 'skipped',
        reason: 'server_unreachable',
        clearing: true,
      });
      expect(again, lost).toBe(3600);
      expect(servers.containers.get(edge)?.size, lost).toBe(lost === 'volume' ? 1 : 2);
      servers.away.clear();
      servers.refuse = () => undefined;
      await connected(30 * DAY);
      // Its first words wake the test.
      await admin.query("DELETE FROM shipkeep_jobs.job WHERE name = 'backup-run'");
      await fixture.app
        .get(NodeHellos)
        .deliver(
          { organizationId: fixture.organizationId, nodeId: edge, serial: '' },
          create(HelloSchema, {}),
        );
      expect(await waiting()).toContainEqual({ backupId: backup.id, test: true });
      await play(backup);
      untouched(lost);
      expect(await tested(backup), lost).toMatchObject({ state: 'skipped', clearing: false });
    }
  }, 60_000);
  const waiting = async () =>
    (
      await admin.query<{ data: { backupId: string; test?: true } }>(
        "SELECT data FROM shipkeep_jobs.job WHERE name = 'backup-run' AND state = 'created'",
      )
    ).rows.map(({ data: { backupId, test } }) => ({ backupId, ...(test ? { test } : {}) }));

  it('asks nothing more of a server that was removed', async () => {
    const backup = await backedUp();
    servers.refuse = (_action, key) => (key.endsWith(':stop') ? REFUSED : undefined);
    for (let round = 0; round < 10; round++) {
      await run(backup);
      await servers.serve(edge);
    }
    expect(await tested(backup)).toMatchObject({ state: 'passed', clearing: true });
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [edge]);
    expect(await run(backup)).toBeUndefined();
    expect(await tested(backup)).toMatchObject({ state: 'passed', clearing: false });
    expect(await actions(backup)).toEqual(['started', 'passed', 'cleared']);
  });

  it('says what it lacks when the server has no room, and tries again with the next backup', async () => {
    for (const [change, reason] of [
      [{ memory_bytes: 1.5 * GiB }, 'no_memory'],
      // Less than the limit of one container, which Docker would refuse (ADR 0041).
      [{ cpu_count: 1, reserved_cpu_millis: 600 }, 'no_cpu'],
      [{ disk_free_bytes: 12 * GiB }, 'no_disk'],
      [{ agent_version: '0.1.0-beta.3' }, 'agent_outdated'],
    ] as const) {
      await begin();
      await facts(change);
      const backup = await backedUp();
      expect(await run(backup)).toBeUndefined();
      expect(servers.asked).toEqual([]);
      const last = { state: 'skipped', reason, foundTables: null, clearing: false };
      expect(await tested(backup), reason).toMatchObject({
        ...last,
        message: expect.stringMatching(/server/) as string,
      });
      expect(await actions(backup)).toEqual(['skipped']);
      const tests = await shown();
      expect(tests).toMatchObject({ level: 'pending', lastPassedAt: null, last });
      expect(Date.parse(tests.nextAt ?? '') - now).toBeLessThanOrEqual(DAY);
    }
    // Yesterday, and now: what the API says is read at the time it is.
    now -= DAY;
    await begin();
    await facts({ memory_bytes: 1.5 * GiB });
    await run(await backedUp());
    await facts({ memory_bytes: 8 * GiB });
    now += DAY;
    const next = await backedUp();
    await play(next);
    expect(await shown()).toMatchObject({
      level: 'current',
      last: { backupId: next.id, state: 'passed' },
    });
  });

  it('keeps its room on the server until it is gone', async () => {
    await facts({ memory_bytes: 3 * GiB });
    const backup = await backedUp();
    await run(backup);
    const another = () =>
      fixture.post(`${fixture.environment}/databases`, 'owner', {
        name: 'second-db',
        engine: 'postgresql',
        serverId: edge,
        memoryBytes: 2 * GiB,
      });
    expect((await another().expect(409)).body).toMatchObject({ code: 'database_not_placed' });
    await play(backup);
    await another().expect(201);
  });

  it('refuses an agent that knows no scratch volume before it makes anything', async () => {
    const backup = await backedUp();
    servers.refuse = ({ case: kind, value }) =>
      kind === 'removeVolume' && !value.confirmationToken ? 'invalid action input' : undefined;
    await play(backup);
    expect(asked()).toEqual(['probe']);
    untouched();
    expect(await tested(backup)).toMatchObject({ state: 'skipped', reason: 'agent_outdated' });
  });

  it('fails when fewer tables came back, until a later one passes', async () => {
    now -= 7 * DAY;
    servers.tables = 11;
    const backup = await backedUp();
    await play(backup);
    untouched();
    expect(await tested(backup)).toMatchObject({
      state: 'failed',
      reason: 'tables_differ',
      expectedTables: 12,
      foundTables: 11,
    });
    expect(await shown()).toMatchObject({ level: 'failed', lastPassedAt: null });
    // It read the archive, so the next one is in a week.
    now += DAY;
    const early = await backedUp();
    expect(await run(early)).toBeUndefined();
    expect(await tested(early)).toBeNull();
    now += 6 * DAY;
    servers.tables = 7;
    const later = await backedUp({ tables: 7 });
    await play(later);
    expect(await tested(later)).toMatchObject({ state: 'passed', foundTables: 7 });
    expect(await shown()).toMatchObject({ level: 'current' });
  });

  it('is for good backups of a schedule that asks for it, and no other', async () => {
    for (const changes of [
      { scheduled: false, scheduleId: null },
      { state: 'failed', failure: 'dump_failed' },
      { deletedAt: clock() },
      { databaseId: null },
    ] as const) {
      const backup = await backedUp(changes);
      expect(await run(backup)).toBeUndefined();
    }
    await schedule({ restoreTests: false }).expect(204);
    expect(await run(await backedUp())).toBeUndefined();
    const { rows } = await admin.query('SELECT 1 FROM restore_tests');
    expect(rows).toEqual([]);
    expect(servers.asked).toEqual([]);
    expect(await shown()).toEqual({
      enabled: false,
      level: 'off',
      lastPassedAt: null,
      nextAt: null,
      last: null,
    });
  });

  it('reads its backup, which nothing removes meanwhile, and its archive only then', async () => {
    const backup = await backedUp();
    while (!asked().includes('configure')) {
      await run(backup);
      await servers.serve(edge);
    }
    await run(backup);
    const { rows } = await admin.query<{ action_id: string }>(
      'SELECT action_id FROM restore_tests',
    );
    const sign = () =>
      fixture.app
        .get(TransferSigning)
        .sign(
          { organizationId: fixture.organizationId, nodeId: edge, serial: '' },
          { actionId: rows[0].action_id, firstPart: 1, count: 2 },
          clock(),
        );
    expect((await sign())?.parts.map(({ number }: Pick<StoredPart, 'number'>) => number)).toEqual([
      1, 2,
    ]);

    const confirmed = async () => {
      const body = { action: 'backup.delete', target: backup.id, name: 'orders-db' };
      const { token } = (await fixture.post(`${fixture.root}/confirmations`, 'owner', body))
        .body as {
        token: string;
      };
      return fixture.post(`${fixture.environment}/backups/${backup.id}/remove`, 'owner', {
        confirmation: token,
      });
    };
    const refused = await confirmed();
    expect(refused.body).toMatchObject({ status: 409, code: 'backup_restoring' });
    const tenant = <T>(work: () => Promise<T>) =>
      fixture.database.runTenant(fixture.organizationId, work);
    const store = fixture.app.get<BackupStore>(BACKUP_STORE);
    // Retention leaves it for the next time, as a restore's.
    await admin.query('UPDATE backup_schedules SET keep = 1');
    await backedUp();
    await tenant(() =>
      fixture.app.get(BackupRemovals, { strict: false }).retain(scheduleId, clock()),
    );
    expect((await tenant(() => store.byId(backup.id)))?.deletedAt).toBeNull();
    expect(await tenant(() => store.usesTarget(targetId))).toBe(true);

    await play(backup);
    // Over: no more addresses, whatever the server asks.
    expect(await sign()).toBeUndefined();
    expect(await tenant(() => store.usesTarget(targetId))).toBe(false);
    expect((await confirmed()).status).toBe(204);
  });

  it('goes on to its end when the database is deleted meanwhile', async () => {
    const backup = await backedUp();
    while (!asked().includes('create')) {
      await run(backup);
      await servers.serve(edge);
    }
    const confirmation = { action: 'database.delete', target: databaseId, name: 'orders-db' };
    const { token } = (await fixture.post(`${fixture.root}/confirmations`, 'owner', confirmation))
      .body as { token: string };
    await fixture.post(`${database()}/delete`, 'owner', { confirmation: token }).expect(202);
    const runs = fixture.app.get(DatabaseRuns);
    while ((await runs.run(fixture.organizationId, databaseId, clock)) === 'wait')
      await servers.serve(edge);
    await play(backup);
    expect(servers.containers.get(edge)?.size).toBe(0);
    expect(servers.held(edge).size).toBe(0);
    const { body } = await fixture.get(`${fixture.environment}/backups`).expect(200);
    expect((body as { items: { restoreTest: Test }[] }).items[0].restoreTest).toMatchObject({
      state: 'passed',
      clearing: false,
    });
  });

  it('is off by default, set with the schedule, and kept when a change says nothing of it', async () => {
    await begin(false);
    await fixture.post(`${database()}/backup-schedule/remove`, 'owner', {}).expect(204);
    await schedule({}).expect(204);
    expect(await shown()).toMatchObject({ enabled: false, level: 'off' });
    for (const restoreTests of ['yes', 1, null])
      if (restoreTests !== null) await schedule({ restoreTests }).expect(400);
    await schedule({ restoreTests: true }).expect(204);
    expect(await shown()).toMatchObject({ enabled: true, level: 'pending' });
    await schedule({ keep: 7 }).expect(204);
    expect(await shown()).toMatchObject({ enabled: true });
    // A change of it alone does not make a late backup look timely.
    const since = async () =>
      (
        await admin.query<{ set_at: Date; restore_tests_since: Date | null }>(
          'SELECT set_at, restore_tests_since FROM backup_schedules',
        )
      ).rows[0];
    const before = await since();
    await schedule({ keep: 7, restoreTests: false }).expect(204);
    expect(await since()).toEqual({ ...before, restore_tests_since: null });
    const events = await auditLog().findMany({
      where: { action: 'database.backup_schedule_set' },
      orderBy: { id: 'desc' },
      take: 1,
    });
    expect(events[0].metadata).toMatchObject({ restoreTests: false, previousRestoreTests: true });
  });

  it('belongs to the schedule: who may only deploy does not turn it off', async () => {
    await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: 'production', protected: false })
      .expect(200);
    const refused = await fixture.post(`${database()}/backup-schedule`, 'environmentDeveloper', {
      cron: '0 3 * * *',
      restoreTests: false,
    });
    expect(refused.body).toMatchObject({ status: 403, code: 'backup_schedule_protected' });
    expect(await shown()).toMatchObject({ enabled: true });
    await fixture
      .post(`${fixture.environment}/settings`, 'owner', { name: 'production', protected: true })
      .expect(200);
  });

  it('is woken by the answers of its server, apart from its backup, which has ended', async () => {
    await admin.query("DELETE FROM shipkeep_jobs.job WHERE name = 'backup-run'");
    const backup = await backedUp();
    await run(backup);
    expect(await waiting()).toEqual([]);
    await servers.serve(edge);
    expect(await waiting()).toEqual([{ backupId: backup.id, test: true }]);
  });
});
