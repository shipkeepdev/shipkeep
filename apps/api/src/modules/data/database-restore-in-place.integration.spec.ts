import { HelloSchema } from '@shipkeep/proto-ts';
import { create } from '@bufbuild/protobuf';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { storedBackup, storedTarget } from '../../testing/backed-up-database';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { MemoryServers } from '../../testing/memory-servers';
import { tenantHttpFixture } from '../../testing/tenant-http';
import type { TenantActor } from '../../testing/tenant-personas';
import { BACKUP_STORAGE } from '../backups/application/ports';
import { NodeHellos } from '../fleet/application/node-hellos';

import { DatabaseRuns } from './application/database-runs';

const GiB = 2 ** 30;
const MINUTE = 60_000;
const OLD = 'what was there';
const BACKUP = 'what the backup holds';
const BESIDE = [
  'network',
  'pull',
  'volume',
  'stop',
  'remove',
  'create',
  'start',
  'configure',
  'restore',
  'close:stop',
  'close:remove',
];
const SWITCH = [
  'old:stop',
  'network',
  'pull',
  'volume',
  'stop',
  'remove',
  'create',
  'start',
  'configure',
];

interface Shown {
  readonly id: string;
  readonly state: string;
  readonly failure: string | null;
  readonly server: { readonly id: string; readonly name: string };
  readonly container: { readonly name: string };
  readonly restore: {
    readonly backupId: string;
    readonly inPlace: boolean;
    readonly state: string;
    readonly failure: string | null;
  } | null;
  readonly formerServers: readonly { readonly id: string; readonly name: string }[];
}

/**
 * A backup in place of a database (ADR 0038, section 7, M5.3b) with PostgreSQL and the restricted
 * runtime role, on servers in memory that keep what each volume holds. After every failure, and
 * wherever the control plane was killed, the database answers with what it held, or with all of the
 * backup.
 */
describe('a backup restored in place of a database', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let servers: MemoryServers;
  let edge: string;
  let other: string;
  let targetId: string;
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
    edge = await server('edge-1');
    other = await server('edge-2');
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
    await room(edge, 500);
    await emptied();
    await admin.query("UPDATE agent_actions SET state = 'failed' WHERE completed_at IS NULL");
    await connected(edge, 30 * 24 * 60);
    await connected(other, 30 * 24 * 60);
    await fixture.prisma.identityThrottle.deleteMany();
    servers = new MemoryServers(fixture, clock, BACKUP);
    targetId = await storedTarget(fixture);
  });

  async function emptied(): Promise<void> {
    await admin.query("UPDATE databases SET state = 'deleting', failure = NULL");
    for (const table of [
      'restores',
      'database_logins',
      'allocations',
      'volumes',
      'backup_schedules',
      'databases',
      'backups',
      'backup_targets',
    ])
      await admin.query(`DELETE FROM ${table}`);
  }
  const server = (name: string, memoryGiB = 64) =>
    enrollTestNode(fixture, {
      name,
      facts: {
        hostname: name,
        architecture: 'amd64',
        cpu_count: 16,
        memory_bytes: memoryGiB * GiB,
        disk_free_bytes: 500 * GiB,
        agent_version: '0.1.0',
      },
    });
  /** What is free on the disk of a server. */
  const room = (nodeId: string, freeGiB: number) =>
    admin.query(
      `UPDATE nodes SET facts = facts || jsonb_build_object('disk_free_bytes', $2::bigint)
       WHERE id = $1`,
      [nodeId, freeGiB * GiB],
    );
  /** Last heard of that many minutes from now, before it when negative. */
  const connected = (nodeId: string, minutes: number) =>
    admin.query('UPDATE nodes SET last_heartbeat_at = $2 WHERE id = $1', [
      nodeId,
      new Date(now + minutes * MINUTE),
    ]);
  const clock = () => new Date(now);
  const run = (id: string) => fixture.app.get(DatabaseRuns).run(fixture.organizationId, id, clock);
  const path = ({ id }: Pick<Shown, 'id'>) => `${fixture.environment}/databases/${id}`;
  const read = async (database: Pick<Shown, 'id'>) =>
    (await fixture.get(path(database)).expect(200)).body as Shown;
  const operate = (database: Pick<Shown, 'id'>, operation: string) =>
    fixture.post(`${path(database)}/${operation}`, 'owner', {});

  /** Plays every server until nothing is left to do now. Returns the steps done, by their keys. */
  async function play({ id }: Pick<Shown, 'id'>): Promise<string[]> {
    const from = servers.asked.length;
    for (let round = 0; (await run(id)) === 'wait'; round++) {
      if (round > 60) throw new Error('the restore never ends');
      for (const node of [edge, other]) await servers.serve(node);
    }
    return servers.asked.slice(from).map(({ key }) => key.replace(/^db:[^:]+:[^:]+:/, ''));
  }
  /** orders-db on edge-1, which holds what it held, with one backup. */
  async function database(
    engine: { engine: string; major?: string } = { engine: 'postgresql' },
  ): Promise<{ orders: Shown; backupId: string }> {
    const orders = (
      await fixture
        .post(`${fixture.environment}/databases`, 'owner', {
          name: 'orders-db',
          ...engine,
          serverId: edge,
        })
        .expect(201)
    ).body as Shown;
    await play(orders);
    for (const name of servers.held(edge).keys()) servers.held(edge).set(name, OLD);
    const { id: backupId } = await storedBackup(fixture, targetId, {
      databaseId: orders.id,
      ...engine,
    });
    return { orders, backupId };
  }
  const confirmed = async (
    database: Pick<Shown, 'id'>,
    name = 'orders-db',
    actor: TenantActor = 'owner',
  ) =>
    fixture.post(`${fixture.root}/confirmations`, actor, {
      action: 'database.restore',
      target: database.id,
      name,
    });
  async function ask(
    database: Pick<Shown, 'id'>,
    backupId: string,
    body: object = {},
    actor: TenantActor = 'owner',
  ) {
    const { token } = (await confirmed(database)).body as { token: string };
    return fixture.post(`${path(database)}/backups/${backupId}/restore`, actor, {
      confirmation: token,
      ...body,
    });
  }
  async function restoring(database: Pick<Shown, 'id'>, backupId: string, body: object = {}) {
    const answer = await ask(database, backupId, body);
    expect([answer.status, (answer.body as { code?: string }).code]).toEqual([202, undefined]);
    return answer.body as Shown;
  }
  /** What answers at the address of the database, where exactly one container must. */
  const answering = () => {
    const serving = servers.serving('orders-db');
    expect(serving).toHaveLength(1);
    return serving[0];
  };
  const volumes = async () =>
    (
      await admin.query<{ name: string; docker_name: string; node_id: string; detached: boolean }>(
        `SELECT name, docker_name, node_id, detached_at IS NOT NULL AS detached FROM volumes
         ORDER BY created_at, id`,
      )
    ).rows;
  const audited = async (from = 0) =>
    (
      await auditLog().findMany({
        where: { action: { startsWith: 'database.' } },
        orderBy: { id: 'asc' },
      })
    )
      .slice(from)
      .map(({ action, metadata }) => ({ action, ...(metadata as Record<string, unknown>) }));
  const day = () => new Date(now).toISOString().slice(0, 10).replaceAll('-', '');

  it('fills a volume beside the database, then puts it in its place, and keeps the other', async () => {
    const { orders, backupId } = await database();
    const before = (await audited()).length;
    const asked = await restoring(orders, backupId);
    // It goes on as it was, for as long as that takes.
    expect(asked).toMatchObject({
      state: 'running',
      restore: { backupId, inPlace: true, state: 'restoring', failure: null },
    });
    const during: string[] = [];
    servers.refuse = (_action, key) => {
      during.push(
        `${key.split(':').slice(3).join(':')} ${servers
          .serving('orders-db')
          .map(({ holds }) => holds)
          .join()}`,
      );
      return undefined;
    };
    const done = await play(orders);
    expect(done).toEqual([...BESIDE, ...SWITCH, 'stop', 'remove']);
    expect(during.slice(0, BESIDE.length + 1)).toEqual(
      [...BESIDE, 'old:stop'].map((key) => `${key} ${OLD}`),
    );
    expect(answering()).toEqual({ nodeId: edge, holds: BACKUP });
    const restored = await read(orders);
    expect(restored).toMatchObject({
      state: 'running',
      failure: null,
      restore: { state: 'succeeded', failure: null },
      formerServers: [],
    });
    expect(restored.container.name).not.toBe(orders.container.name);
    // One container is left, and both volumes, each with what it held.
    expect([...(servers.containers.get(edge)?.keys() ?? [])]).toEqual([restored.container.name]);
    const [old, data] = await volumes();
    expect(old).toMatchObject({ name: `data-${day()}-2`, detached: true });
    expect(data).toMatchObject({ name: 'data', detached: false });
    expect(servers.held(edge).get(old.docker_name)).toBe(OLD);
    expect(servers.held(edge).get(data.docker_name)).toBe(BACKUP);
    expect((await audited(before)).map(({ action }) => action)).toEqual([
      'database.restore_requested',
      'database.restore_switching',
      'database.restored',
      'database.container_removed',
    ]);
    // It is a database like any other: it starts again on that volume, with its logins.
    await operate(orders, 'restart').expect(200);
    await play(orders);
    expect(answering().holds).toBe(BACKUP);
  });

  it('answers with what it held, or with the backup, whatever step fails', async () => {
    for (const [prefix, names] of [
      ['rs-', BESIDE],
      ['', SWITCH],
    ] as const)
      for (const name of names) {
        servers = new MemoryServers(fixture, clock, BACKUP);
        await emptied();
        targetId = await storedTarget(fixture);
        const { orders, backupId } = await database();
        const operation = 2;
        await restoring(orders, backupId);
        servers.refuse = (_action, key) =>
          key ===
            (prefix
              ? key.replace(/^(db:[^:]+:rs-[^:]+:).*$/, `$1${name}`)
              : `db:${orders.id}:${String(operation)}:${name}`) && key.includes(prefix || ':2:')
            ? 'action failed'
            : undefined;
        await play(orders);
        const what = `${prefix}${name} failed`;
        expect(answering(), what).toEqual({ nodeId: edge, holds: OLD });
        const after = await read(orders);
        expect(after, what).toMatchObject({
          state: 'running',
          failure: null,
          container: { name: orders.container.name },
          restore: { state: 'failed', failure: expect.any(String) as string },
        });
        // What was made for it is gone, but for its volume.
        expect([...(servers.containers.get(edge)?.keys() ?? [])], what).toEqual([
          orders.container.name,
        ]);
        expect(
          (await volumes()).map((volume) => [volume.name.replace(/-.*/, ''), volume.detached]),
        ).toEqual([
          ['data', false],
          ['restored', true],
        ]);
        // Asked again, it succeeds.
        servers.refuse = () => undefined;
        await restoring(orders, backupId);
        await play(orders);
        expect(answering(), `${what}, then asked again`).toEqual({ nodeId: edge, holds: BACKUP });
      }
  }, 240_000);

  it('answers with one or the other wherever the control plane was killed', async () => {
    // Killed again and again, every few transactions, from another one each time: together, the runs
    // are killed everywhere.
    const EVERY = 7;
    for (let first = 0; first < EVERY; first++) {
      servers = new MemoryServers(fixture, clock, BACKUP);
      await emptied();
      targetId = await storedTarget(fixture);
      const { orders, backupId } = await database();
      await restoring(orders, backupId);
      power();
      steps = first;
      let kills = 0;
      for (let round = 0; ; round++) {
        if (round > 200) throw new Error('the restore never ends');
        try {
          if ((await run(orders.id)) === 'done') break;
          await servers.serve(edge);
        } catch (error: unknown) {
          if (!dead) throw error;
          kills++;
          power();
          steps = EVERY;
        }
        // Nobody answers for the time the switch takes, and never two.
        expect(servers.serving('orders-db').length).toBeLessThanOrEqual(1);
      }
      power();
      expect(kills).toBeGreaterThan(10);
      expect(answering(), `first killed after ${String(first)}`).toEqual({
        nodeId: edge,
        holds: BACKUP,
      });
      expect((await read(orders)).restore?.state).toBe('succeeded');
      expect(servers.containers.get(edge)?.size).toBe(1);
      const { rows } = await admin.query<{ count: string }>(
        `SELECT count(*) FROM agent_actions WHERE idempotency_key LIKE 'db:' || $1 || ':%'
           AND idempotency_key NOT LIKE 'db:' || $1 || ':1:%'`,
        [orders.id],
      );
      expect(rows[0].count).toBe(String(BESIDE.length + SWITCH.length + 2));
    }
  }, 120_000);

  it('fills a new volume again after MySQL left a part of the backup in the first', async () => {
    const { orders, backupId } = await database({ engine: 'mysql', major: '8.4' });
    servers.stopsHalfway = "the database's restore failed";
    await restoring(orders, backupId);
    await play(orders);
    expect(answering().holds).toBe(OLD);
    expect(await read(orders)).toMatchObject({
      state: 'running',
      restore: { state: 'failed', failure: expect.stringMatching(/not restored/) as string },
    });
    servers.stopsHalfway = undefined;
    await restoring(orders, backupId);
    await play(orders);
    expect(answering().holds).toBe(BACKUP);
    const asked = servers.asked.flatMap(({ action }) =>
      action.case === 'restoreDatabase' ? [action.value.login?.name] : [],
    );
    expect(asked).toEqual(['app', 'app']);
    // The one it had, the one that holds a part, and the one that serves.
    expect(await volumes()).toHaveLength(3);
  });

  it('moves to another server, and comes back when it does not run there', async () => {
    const { orders, backupId } = await database();
    await restoring(orders, backupId, { serverId: other });
    servers.refuse = (_action, key) => (key.endsWith(':2:start') ? 'action failed' : undefined);
    await play(orders);
    expect(answering()).toEqual({ nodeId: edge, holds: OLD });
    expect(await read(orders)).toMatchObject({
      state: 'running',
      server: { id: edge },
      restore: { state: 'failed', failure: expect.stringMatching(/not started/) as string },
    });
    expect(servers.containers.get(other)?.size).toBe(0);

    // The container it replaced stopped for the switch: it is no danger while it waits to go.
    servers.refuse = (_action, key) => (/:al-[^:]+:remove/.test(key) ? 'action failed' : undefined);
    await restoring(orders, backupId, { serverId: other });
    for (let round = 0; (await read(orders)).restore?.state !== 'succeeded'; round++) {
      if (round > 60) throw new Error('the restore never ends');
      await run(orders.id);
      for (const node of [edge, other]) await servers.serve(node);
    }
    expect((await read(orders)).formerServers).toEqual([]);
    servers.refuse = () => undefined;
    now += 6 * MINUTE;
    await play(orders);
    expect(answering()).toEqual({ nodeId: other, holds: BACKUP });
    expect(await read(orders)).toMatchObject({
      state: 'running',
      server: { id: other },
      formerServers: [],
    });
    expect(servers.containers.get(edge)?.size).toBe(0);
    expect((await volumes()).filter(({ detached }) => !detached)).toEqual([
      expect.objectContaining({ name: 'data', node_id: other }),
    ]);
  });

  it('goes on without a server that is lost, and ends what still runs there once it is back', async () => {
    const { orders, backupId } = await database();
    servers.away.add(edge);
    await connected(edge, -5);
    // Nothing can be beside it there.
    expect((await ask(orders, backupId)).body).toMatchObject({
      code: 'database_not_placed',
      detail: expect.stringMatching(/both need their room/) as string,
    });
    await restoring(orders, backupId, { serverId: other });
    await play(orders);
    // The old data still answers on the lost server, and the page can say so.
    expect(servers.serving('orders-db')).toEqual([
      { nodeId: edge, holds: OLD },
      { nodeId: other, holds: BACKUP },
    ]);
    const restored = await read(orders);
    expect(restored).toMatchObject({
      state: 'running',
      server: { id: other },
      restore: { state: 'succeeded' },
      formerServers: [{ id: edge, name: 'edge-1' }],
    });
    // Nothing is asked of it, however long it is away.
    now += 120 * MINUTE;
    const asked = servers.asked.length;
    expect(await run(orders.id)).toBe('done');
    await admin.query('DELETE FROM shipkeep_jobs.job');

    servers.away.delete(edge);
    await connected(edge, 1);
    await fixture.app
      .get(NodeHellos)
      .deliver(
        { organizationId: fixture.organizationId, nodeId: edge, serial: '' },
        create(HelloSchema, {}),
      );
    const { rows } = await admin.query<{ data: { databaseId?: string } }>(
      "SELECT data FROM shipkeep_jobs.job WHERE name = 'database-run'",
    );
    expect(rows.map(({ data }) => data.databaseId)).toEqual([orders.id]);
    await play(orders);
    expect(
      servers.asked.slice(asked).map(({ nodeId, key }) => [nodeId, key.split(':').at(-1)]),
    ).toEqual([
      [edge, 'stop'],
      [edge, 'remove'],
    ]);
    expect(answering()).toEqual({ nodeId: other, holds: BACKUP });
    expect((await read(orders)).formerServers).toEqual([]);
    // Its data is still on its volume.
    const [old] = await volumes();
    expect(servers.held(edge).get(old.docker_name)).toBe(OLD);
  });

  it('says both reasons when neither runs, and starts again as it was', async () => {
    const { orders, backupId } = await database();
    await restoring(orders, backupId);
    servers.refuse = (_action, key) =>
      /:2:(back:)?start$/.test(key) ? 'action failed' : undefined;
    await play(orders);
    const failed = await read(orders);
    expect(failed).toMatchObject({
      state: 'failed',
      failure: expect.stringMatching(/did not come back either/) as string,
      restore: { state: 'failed', failure: failed.failure },
      container: { name: orders.container.name },
    });
    servers.refuse = () => undefined;
    await operate(orders, 'start').expect(200);
    await play(orders);
    expect(answering()).toEqual({ nodeId: edge, holds: OLD });
  });

  it('starts a database that was stopped, and leaves it stopped when that fails', async () => {
    const { orders, backupId } = await database();
    await operate(orders, 'stop').expect(200);
    await play(orders);
    await restoring(orders, backupId);
    servers.refuse = (_action, key) => (key.endsWith(':3:create') ? 'action failed' : undefined);
    await play(orders);
    expect(await read(orders)).toMatchObject({ state: 'stopped', restore: { state: 'failed' } });
    expect(servers.serving('orders-db')).toEqual([]);
    servers.refuse = () => undefined;
    await restoring(orders, backupId);
    await play(orders);
    expect((await read(orders)).state).toBe('running');
    expect(answering().holds).toBe(BACKUP);
  });

  it('goes where placement says once its server was removed', async () => {
    const { orders, backupId } = await database();
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [edge]);
    try {
      await restoring(orders, backupId);
      await play(orders);
      expect(await read(orders)).toMatchObject({
        state: 'running',
        server: { id: other },
        restore: { state: 'succeeded' },
        // Shipkeep can stop nothing there any more.
        formerServers: [],
      });
      expect(servers.serving('orders-db').find(({ nodeId }) => nodeId === other)?.holds).toBe(
        BACKUP,
      );
    } finally {
      await admin.query("UPDATE nodes SET status = 'ready' WHERE id = $1", [edge]);
    }
  });

  it('is the only operation of its database', async () => {
    const { orders, backupId } = await database();
    const busy = async (work: Promise<{ status: number; body: unknown }>) => {
      const { status, body } = await work;
      return [status, (body as { code: string }).code];
    };
    // While another one is under way.
    await operate(orders, 'rotate-password').expect(200);
    expect(await busy(ask(orders, backupId))).toEqual([409, 'database_busy']);
    await play(orders);
    const running = await storedBackup(fixture, targetId, {
      databaseId: orders.id,
      state: 'copying',
      endedAt: null,
    });
    expect(await busy(ask(orders, backupId))).toEqual([409, 'copy_running']);
    // Nor while one waits to try again, which would meet the switch.
    await admin.query(
      "UPDATE backups SET state = 'waiting', failure = 'copy_interrupted', retry_at = now() WHERE id = $1",
      [running.id],
    );
    expect(await busy(ask(orders, backupId))).toEqual([409, 'copy_running']);
    await admin.query(
      "UPDATE backups SET state = 'cancelled', retry_at = NULL, ended_at = now() WHERE id = $1",
      [running.id],
    );

    await restoring(orders, backupId);
    for (const operation of ['stop', 'restart', 'update', 'rotate-password'])
      expect(await busy(operate(orders, operation)), operation).toEqual([409, 'database_busy']);
    expect(await busy(ask(orders, backupId))).toEqual([409, 'database_busy']);
    expect(await busy(operate(orders, 'backups'))).toEqual([409, 'database_restoring']);
    const { token } = (
      await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'database.delete',
          target: orders.id,
          name: 'orders-db',
        })
        .expect(201)
    ).body as { token: string };
    expect(
      await busy(fixture.post(`${path(orders)}/delete`, 'owner', { confirmation: token })),
    ).toEqual([409, 'database_busy']);
    // Nor can anyone delete the volume that it fills.
    const [, filling] = (
      await admin.query<{ id: string; name: string }>(
        'SELECT id, name FROM volumes ORDER BY created_at, id',
      )
    ).rows;
    const removal = (
      await fixture
        .post(`${fixture.root}/confirmations`, 'owner', {
          action: 'volume.remove',
          target: filling.id,
          name: filling.name,
        })
        .expect(201)
    ).body as { token: string };
    expect(
      await busy(
        fixture.post(`${fixture.environment}/volumes/${filling.id}/remove`, 'owner', {
          confirmation: removal.token,
        }),
      ),
    ).toEqual([409, 'volume_restoring']);
    await play(orders);
    expect(answering().holds).toBe(BACKUP);
  });

  it('is asked with its name typed, by who may delete it, and needs room for both', async () => {
    const { orders, backupId } = await database();
    expect((await confirmed(orders, 'orders')).status).toBe(400);
    for (const actor of [
      'environmentDeveloper',
      'projectDeveloper',
      'environmentViewer',
      'outsider',
    ] as const) {
      expect((await confirmed(orders, 'orders-db', actor)).status, actor).toBe(404);
      expect((await ask(orders, backupId, {}, actor)).status, actor).toBe(404);
    }
    const restore = (confirmation: string) =>
      fixture.post(`${path(orders)}/backups/${backupId}/restore`, 'owner', { confirmation });
    expect((await restore('not-a-token')).status).toBe(400);
    // The confirmation of its deletion is another one.
    const deletion = (
      await fixture.post(`${fixture.root}/confirmations`, 'owner', {
        action: 'database.delete',
        target: orders.id,
        name: 'orders-db',
      })
    ).body as { token: string };
    expect((await restore(deletion.token)).status).toBe(400);
    // Only a backup of this very database takes its place.
    const foreign = await storedBackup(fixture, targetId, { databaseId: null });
    expect((await ask(orders, foreign.id)).status).toBe(404);
    expect((await ask(orders, uuidv7())).status).toBe(404);

    await room(edge, 15);
    const full = await ask(orders, backupId);
    expect(full.status).toBe(409);
    expect(full.body).toMatchObject({
      code: 'database_not_placed',
      detail: expect.stringMatching(
        /both need their room.*edge-1 does not have enough disk space/,
      ) as string,
    });
    await room(edge, 500);
    expect((await admin.query('SELECT 1 FROM restores')).rowCount).toBe(0);
    expect(await volumes()).toHaveLength(1);

    // None of these refusals spent the confirmation, which works once.
    const { token } = (await confirmed(orders)).body as { token: string };
    await restore(token).expect(202);
    await play(orders);
    expect((await restore(token)).status).toBe(400);
  });

  it('gives back the room it took beside the database', async () => {
    const { orders, backupId } = await database();
    await restoring(orders, backupId);
    await play(orders);
    const { rows } = await admin.query<{ state: string }>(
      "SELECT state FROM allocations WHERE state <> 'stopped'",
    );
    expect(rows).toEqual([{ state: 'placed' }]);
  });
});
