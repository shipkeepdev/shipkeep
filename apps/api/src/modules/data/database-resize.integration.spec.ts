import { create } from '@bufbuild/protobuf';
import { type ActionRequest, ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { auditLog } from '../../testing/audit-log';
import { backupRow, type DatabaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';

import { DatabaseRuns } from './application/database-runs';

const GIB = 2 ** 30;

interface DatabaseBody {
  readonly id: string;
  readonly state: string;
  readonly cpuMillis: number;
  readonly memoryBytes: number;
  readonly diskBytes: number;
}

/** Another size for a managed database (ADR 0038, sections 2 and 9, #814), its agent played here. */
describe('the resize of a database with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await enrollTestNode(fixture, {
      name: 'edge-1',
      facts: {
        hostname: 'edge-1',
        architecture: 'amd64',
        cpu_count: 4,
        memory_bytes: 8 * GIB,
        disk_free_bytes: 100 * GIB,
        cpu_features: 'avx',
        kernel_version: '6.8.0',
      },
    });
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
    await admin.query('UPDATE nodes SET last_heartbeat_at = now() WHERE id = $1', [nodeId]);
  });

  const databases = () => `${fixture.environment}/databases`;
  const resize = (
    id: string,
    body: object,
    actor: 'owner' | 'environmentDeveloper' | 'environmentViewer' | 'outsider' = 'owner',
  ) => fixture.post(`${databases()}/${id}/resize`, actor, body);
  const read = async (id: string) =>
    (await fixture.get(`${databases()}/${id}`).expect(200)).body as DatabaseBody &
      Readonly<Record<string, unknown>>;

  /**
   * Plays the agent until the operation ends: answers each action the server is sent, with what
   * `refuse` says in place of a success. Returns the actions, in order.
   */
  async function agent(
    id: string,
    refuse: (action: ActionRequest['action']) => string | undefined = () => undefined,
  ): Promise<ActionRequest['action'][]> {
    const { organizationId } = fixture;
    const identity = { organizationId, nodeId, serial: '' };
    const seen: ActionRequest['action'][] = [];
    const actions = fixture.app.get(AgentActions);
    const runs = fixture.app.get(DatabaseRuns);
    for (let round = 0; (await runs.run(organizationId, id)) === 'wait'; round++) {
      if (round > 40) throw new Error('the operation never ends');
      for (const request of await actions.deliverable(identity, new Set())) {
        seen.push(request.action);
        const error = refuse(request.action);
        await actions.record(
          identity,
          create(ActionUpdateSchema, {
            actionId: request.actionId,
            state: error ? OperationState.FAILED : OperationState.SUCCEEDED,
            ...(error ? { error } : {}),
          }),
        );
      }
    }
    return seen;
  }
  const limits = (actions: readonly ActionRequest['action'][]) =>
    actions.flatMap((action) =>
      action.case === 'createContainer'
        ? [
            {
              cpuMillis: action.value.spec?.resources?.cpuMillis,
              memoryBytes: Number(action.value.spec?.resources?.memoryBytes),
            },
          ]
        : [],
    );

  /** A database that runs, whose data takes `used`. */
  async function running(name: string, body: object = {}, used: number | null = GIB) {
    const { body: created } = await fixture
      .post(databases(), 'owner', { name, engine: 'postgresql', ...body })
      .expect(201);
    const { id } = created as DatabaseBody;
    await agent(id);
    await admin.query(
      'UPDATE volumes SET used_bytes = $2, measured_at = now() WHERE database_id = $1',
      [id, used],
    );
    expect(await read(id)).toMatchObject({ state: 'running' });
    return id;
  }
  /** What its server keeps for it. */
  async function kept(id: string) {
    const { rows } = await admin.query<{ cpu: number; memory: string; disk: string }>(
      `SELECT a.cpu_millis AS cpu, a.memory_bytes AS memory, v.size_bytes AS disk
       FROM allocations a JOIN volumes v ON v.database_id = a.database_id
       WHERE a.database_id = $1`,
      [id],
    );
    return rows.map(({ cpu, memory, disk }) => [cpu, Number(memory) / GIB, Number(disk) / GIB]);
  }
  const events = async (id: string) =>
    (
      await auditLog().findMany({
        where: { targetId: id, action: { startsWith: 'database.resize' } },
        orderBy: { id: 'asc' },
      })
    ).map(({ action, actorId, metadata }) => ({
      action,
      actorId,
      ...(metadata as Record<string, unknown>),
    }));
  async function remove(id: string): Promise<void> {
    await admin.query(
      `UPDATE databases SET state = 'deleting', failure = NULL, previous_cpu_millis = NULL,
         previous_memory_bytes = NULL, previous_disk_bytes = NULL WHERE id = $1`,
      [id],
    );
    await admin.query('UPDATE volumes SET detached_at = now() WHERE database_id = $1', [id]);
    await admin.query('DELETE FROM volumes WHERE database_id = $1', [id]);
    await admin.query('DELETE FROM databases WHERE id = $1', [id]);
  }

  it('makes the container again with its new limits, on the same volume', async () => {
    const id = await running('orders-db');
    const { body } = await resize(id, { cpuMillis: 2000, memoryBytes: 4 * GIB }).expect(200);
    expect(body).toMatchObject({
      state: 'resizing',
      cpuMillis: 2000,
      memoryBytes: 4 * GIB,
      diskBytes: 10 * GIB,
      resizeFailure: null,
    });
    expect((await resize(id, { cpuMillis: 500 }).expect(409)).body).toMatchObject({
      code: 'database_busy',
    });
    const actions = await agent(id);
    expect(actions.map((action) => action.case)).toEqual([
      ...['ensureNetwork', 'pullImage', 'ensureVolume', 'stopContainer', 'removeContainer'],
      ...['createContainer', 'startContainer', 'configureDatabase'],
    ]);
    expect(limits(actions)).toEqual([{ cpuMillis: 2000, memoryBytes: 4 * GIB }]);
    expect(await read(id)).toMatchObject({ state: 'running', memoryBytes: 4 * GIB });
    expect(await kept(id)).toEqual([[2000, 4, 10]]);
    const before = { fromCpuMillis: 1000, fromMemoryBytes: GIB, fromDiskBytes: 10 * GIB };
    const after = { cpuMillis: 2000, memoryBytes: 4 * GIB, diskBytes: 10 * GIB };
    expect(await events(id)).toMatchObject([
      {
        action: 'database.resize_requested',
        actorId: fixture.actors.owner.id,
        from: 'running',
        ...before,
        ...after,
      },
      { action: 'database.resized', actorId: null, from: 'resizing', ...after },
    ]);
    await remove(id);
  });

  it('brings the previous limits back when the new container does not run', async () => {
    const id = await running('undone-db');
    await resize(id, { memoryBytes: GIB / 2, cpuMillis: 1500, diskBytes: 20 * GIB }).expect(200);
    // Until it has ended, its server keeps room for whichever runs in the end.
    expect(await kept(id)).toEqual([[1500, 1, 20]]);
    let refused = 0;
    const actions = await agent(id, (action) =>
      action.case === 'startContainer' && refused++ === 0 ? 'the action failed' : undefined,
    );
    expect(limits(actions)).toEqual([
      { cpuMillis: 1500, memoryBytes: GIB / 2 },
      { cpuMillis: 1000, memoryBytes: GIB },
    ]);
    const size = { cpuMillis: 1000, memoryBytes: GIB, diskBytes: 10 * GIB };
    expect(await read(id)).toMatchObject({
      state: 'running',
      failure: null,
      ...size,
      resizeFailure: expect.stringMatching(/The container was not started/) as string,
    });
    expect(await kept(id)).toEqual([[1000, 1, 10]]);
    expect((await events(id)).at(-1)).toMatchObject({
      action: 'database.resize_undone',
      ...size,
      reason: expect.any(String) as string,
    });

    // Neither runs: the next start has the limits that did.
    await resize(id, { memoryBytes: 2 * GIB }).expect(200);
    await agent(id, (action) =>
      action.case === 'startContainer' ? 'the action failed' : undefined,
    );
    expect(await read(id)).toMatchObject({
      state: 'failed',
      ...size,
      resizeFailure: null,
      failure: expect.stringMatching(/with its previous limits either/) as string,
    });
    expect(await kept(id)).toEqual([[1000, 1, 10]]);
    // One that does not run takes another size at once, for its next start.
    const { body } = await resize(id, { memoryBytes: 3 * GIB }).expect(200);
    expect(body).toMatchObject({ state: 'failed', memoryBytes: 3 * GIB });
    await fixture.post(`${databases()}/${id}/start`, 'owner', {}).expect(200);
    expect(limits(await agent(id))).toEqual([{ cpuMillis: 1000, memoryBytes: 3 * GIB }]);
    await remove(id);
  });

  it('changes what its server keeps of the disk at once, and stops nothing', async () => {
    const id = await running('files-db', {}, 12 * GIB);
    // Past its size, its server takes nothing new (section 9), until this.
    const other = () =>
      fixture.post(databases(), 'owner', { name: 'other-db', engine: 'postgresql' });
    expect((await other().expect(409)).body).toMatchObject({
      details: { servers: [{ name: 'edge-1', reason: 'volume_over_size' }] },
    });
    const { body } = await resize(id, { diskBytes: 20 * GIB }).expect(200);
    expect(body).toMatchObject({
      state: 'running',
      diskBytes: 20 * GIB,
      volume: { usage: 'ok' },
    });
    expect(await agent(id)).toEqual([]);
    expect(await kept(id)).toEqual([[1000, 1, 20]]);
    await remove(((await other().expect(201)).body as DatabaseBody).id);

    expect((await resize(id, { diskBytes: 12 * GIB - 1 }).expect(409)).body).toMatchObject({
      code: 'database_larger_than_disk',
    });
    await resize(id, { diskBytes: 12 * GIB }).expect(200);
    await admin.query('UPDATE volumes SET used_bytes = NULL, measured_at = NULL');
    expect((await resize(id, { diskBytes: 5 * GIB }).expect(409)).body).toMatchObject({
      code: 'database_not_measured',
    });
    const audited = await events(id);
    expect(audited.map(({ action, actorId }) => [action, actorId])).toEqual([
      ['database.resized', fixture.actors.owner.id],
      ['database.resized', fixture.actors.owner.id],
    ]);
    expect(audited[0]).toMatchObject({ fromDiskBytes: 10 * GIB, diskBytes: 20 * GIB });
    await remove(id);
  });

  it('refuses what its server has no room for before anything stops', async () => {
    const id = await running('tight-db');
    const neighbour = await running('neighbour-db', { memoryBytes: 5 * GIB, diskBytes: 60 * GIB });
    for (const [change, reason] of [
      [{ memoryBytes: 3 * GIB + 1 }, 'memory'],
      [{ cpuMillis: 3001 }, 'cpu'],
      // 100 GiB free, 59 and 9 of them promised, and 2 of margin.
      [{ diskBytes: 40 * GIB + 1 }, 'disk'],
    ] as const) {
      const refused = await resize(id, change).expect(409);
      expect(refused.body, reason).toMatchObject({
        code: 'database_not_placed',
        detail: expect.stringMatching(/stays on its server, which has no room/) as string,
        details: { servers: [{ name: 'edge-1', reason }] },
      });
    }
    expect(await read(id)).toMatchObject({ state: 'running', memoryBytes: GIB });
    expect(await agent(id)).toEqual([]);
    expect(await events(id)).toEqual([]);
    await resize(id, { diskBytes: 40 * GIB }).expect(200);
    await resize(id, { memoryBytes: 3 * GIB, cpuMillis: 3000 }).expect(200);
    // Asked at once, two of them never take the same room.
    expect((await resize(neighbour, { memoryBytes: 5 * GIB + 1 }).expect(409)).body).toMatchObject({
      code: 'database_not_placed',
    });
    await agent(id);
    await remove(id);
    await remove(neighbour);
  });

  it('keeps the limits of each engine, and takes nothing else than a size', async () => {
    const id = await running('cache-db', { engine: 'redis' });
    for (const body of [
      {},
      { memoryBytes: GIB / 4 },
      // Redis writes its data more than once: this much memory calls for 10.56 GiB.
      { memoryBytes: 8 * GIB },
      { cpuMillis: 0 },
      { cpuMillis: -1000 },
      { cpuMillis: 1500.5 },
      { cpuMillis: '2000; reboot' },
      { memoryBytes: '4Gi' },
      { diskBytes: 1e30 },
      { diskBytes: [20 * GIB] },
      { cpuMillis: 2000, image: 'redis:latest' },
      { cpuMillis: 2000, state: 'running' },
      { cpuMillis: 2000, engine: 'mysql' },
    ])
      await resize(id, body).expect(400);
    expect(await read(id)).toMatchObject({ state: 'running', cpuMillis: 1000, memoryBytes: GIB });
    // The size it has already changes nothing, and says nothing.
    const { body } = await resize(id, { cpuMillis: 1000, memoryBytes: GIB }).expect(200);
    expect(body).toMatchObject({ state: 'running' });
    expect(await events(id)).toEqual([]);
    await remove(id);
  });

  it('keeps the oplog that MongoDB made, whatever disk it is given', async () => {
    const id = await running('docs-db', { engine: 'mongodb' });
    const oplog = (actions: readonly ActionRequest['action'][]) =>
      actions.flatMap((action) => {
        const command = action.case === 'createContainer' ? (action.value.spec?.command ?? []) : [];
        return command.length ? [command[command.indexOf('--oplogSize') + 1]] : [];
      });
    await resize(id, { diskBytes: 50 * GIB }).expect(200);
    await resize(id, { diskBytes: 30 * GIB }).expect(200);
    await resize(id, { memoryBytes: 2 * GIB }).expect(200);
    expect(oplog(await agent(id))).toEqual(['1024']);
    await remove(id);
  });

  it('waits for the end of a backup, which another container would cost', async () => {
    const id = await running('copied-db');
    const row = {
      id,
      organization_id: fixture.organizationId,
      project_id: fixture.projectId,
      environment_id: fixture.environmentId,
      name: 'copied-db',
    } satisfies DatabaseRow;
    const backup = backupRow(row, {
      ...{ state: 'copying', ended_at: null, size_bytes: null, sha256: null, parts: null },
    });
    await insertRow(admin, 'backups', backup);
    expect((await resize(id, { cpuMillis: 2000 }).expect(409)).body).toMatchObject({
      code: 'copy_running',
    });
    // Nothing stops for the disk.
    await resize(id, { diskBytes: 11 * GIB }).expect(200);
    await admin.query('DELETE FROM backups WHERE id = $1', [backup.id]);
    await resize(id, { cpuMillis: 2000 }).expect(200);
    await agent(id);
    await remove(id);
  });

  it('follows the rule of a deployment, and asks nothing of an older agent or a lost server', async () => {
    const id = await running('ruled-db');
    // The environment is protected. A refusal says nothing of what exists.
    for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const)
      await resize(id, { cpuMillis: 500 }, actor).expect(404);
    const protect = (value: boolean) =>
      fixture
        .post(`${fixture.environment}/settings`, 'owner', { name: 'production', protected: value })
        .expect(200);
    await protect(false);
    await resize(id, { diskBytes: 11 * GIB }, 'environmentViewer').expect(404);
    await resize(id, { diskBytes: 11 * GIB }, 'environmentDeveloper').expect(200);
    await protect(true);

    const version = (value: string) =>
      admin.query('UPDATE nodes SET facts = facts || $1::jsonb', [{ agent_version: value }]);
    await version('0.1.0-beta.3');
    expect((await resize(id, { cpuMillis: 500 }).expect(409)).body).toMatchObject({
      code: 'agent_upgrade_required',
    });
    await version('dev');
    await admin.query("UPDATE nodes SET status = 'removed'");
    expect((await resize(id, { diskBytes: 12 * GIB }).expect(409)).body).toMatchObject({
      code: 'database_server_removed',
    });
    expect(await read(id)).toMatchObject({ cpuMillis: 1000, diskBytes: 11 * GIB });
  });
});
