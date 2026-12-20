import { create, fromBinary } from '@bufbuild/protobuf';
import { Secret } from '@shipkeep/domain';
import {
  type ActionRequest,
  ActionRequestSchema,
  ActionUpdateSchema,
  OperationState,
} from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';

import { DatabaseRuns } from './application/database-runs';
import {
  DATABASE_LOGINS,
  DATABASE_STORE,
  type DatabaseLoginStore,
  type DatabaseStore,
} from './application/ports';
import { type Database, databaseContainer, newDatabase } from './domain/database';

const PASSWORD = 'fakePasswordOfLettersAndDigits0123456789abc';
const MADE = [
  'ensureNetwork',
  'pullImage',
  'ensureVolume',
  'stopContainer',
  'removeContainer',
  'createContainer',
  'startContainer',
  'configureDatabase',
];

/** The operations of a database (ADR 0038, M5.1d) against PostgreSQL, its agent played here. */
describe('the runs of a database with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await enrollTestNode(fixture, { facts: { hostname: 'edge-1' } });
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });

  const tenant = <T>(work: () => Promise<T>) =>
    fixture.database.runTenant(fixture.organizationId, work);
  const store = () => fixture.app.get<DatabaseStore>(DATABASE_STORE);
  const run = (id: string, at = new Date()) =>
    fixture.app.get(DatabaseRuns).run(fixture.organizationId, id, () => at);
  const read = async (id: string) => {
    const stored = await tenant(() => store().byId(id));
    if (!stored) throw new Error('no database');
    return stored.database;
  };
  async function created(name: string): Promise<string> {
    const now = new Date();
    const database: Database = {
      ...newDatabase({ name, engine: 'postgresql' }),
      id: uuidv7(),
      organizationId: fixture.organizationId,
      projectId: fixture.projectId,
      environmentId: fixture.environmentId,
      state: 'creating',
      failure: null,
      operation: 1,
      operationAt: now,
      previousImage: null,
      updateFailure: null,
      createdDiskBytes: null,
      previousSize: null,
      resizeFailure: null,
      rotationCuts: false,
      rotationFailure: null,
      rotationProblem: null,
      createdAt: now,
      updatedAt: now,
    };
    await tenant(async () => {
      await store().create(database, {
        allocationId: uuidv7(),
        nodeId,
        nodeName: 'edge-1',
        nodeRemoved: false,
        container: databaseContainer(database),
        volumeId: uuidv7(),
        volume: `sk-vol-${database.id.slice(-12)}-data`,
        volumeMade: false,
      });
      await fixture.app
        .get<DatabaseLoginStore>(DATABASE_LOGINS)
        .add({ ...database, databaseId: database.id }, 'app', new Secret(PASSWORD));
    });
    return database.id;
  }
  /**
   * Plays the agent until the operation ends: answers each action the server is sent, with
   * what `refuse` says in place of a success. Returns the actions, in order.
   */
  async function agent(
    id: string,
    refuse: (action: ActionRequest['action']) => string | undefined = () => undefined,
  ): Promise<ActionRequest['action'][]> {
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    const seen: ActionRequest['action'][] = [];
    for (let round = 0; (await run(id)) === 'wait'; round++) {
      if (round > 30) throw new Error('the operation never ends');
      for (const request of await fixture.app.get(AgentActions).deliverable(identity, new Set())) {
        seen.push(request.action);
        const error = refuse(request.action);
        await fixture.app.get(AgentActions).record(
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
  const kinds = (actions: ActionRequest['action'][]) => actions.map((action) => action.case);
  const ask = (database: Database, state: 'starting' | 'stopping' | 'restarting', at: Date) =>
    tenant(() =>
      store().move(database, { state, failure: null, operation: database.operation + 1 }, at),
    );

  it('creates it step by step, then stops, starts and restarts it', async () => {
    const id = await created('orders-db');
    const actions = await agent(id);
    expect(kinds(actions)).toEqual(MADE);
    expect(actions.at(-1)?.value).toMatchObject({
      containerId: `sk-orders-db-${id.slice(-12)}-db`,
      logins: [{ name: 'app', password: PASSWORD }],
    });
    expect(await read(id)).toMatchObject({ state: 'running', failure: null, operation: 1 });

    for (const [state, ends, steps] of [
      ['stopping', 'stopped', ['stopContainer']],
      ['starting', 'running', MADE],
      ['restarting', 'running', MADE],
    ] as const) {
      expect(await ask(await read(id), state, new Date())).toBe(true);
      expect(kinds(await agent(id))).toEqual(steps);
      expect((await read(id)).state).toBe(ends);
    }
    const events = await auditLog().findMany({
      where: { targetType: 'database', targetId: id },
      orderBy: { id: 'asc' },
    });
    expect(
      events.map((event) => [event.action, (event.metadata as { from: string }).from]),
    ).toEqual([
      ['database.running', 'creating'],
      ['database.stopped', 'stopping'],
      ['database.running', 'starting'],
      ['database.running', 'restarting'],
    ]);
    expect(await run(id)).toBe('done');
  });

  it('makes its volume once, and starts nothing on a server that lost it', async () => {
    const id = await created('moved-db');
    const asked = (actions: ActionRequest['action'][]) =>
      actions.flatMap((action) => (action.case === 'ensureVolume' ? [action.value.mustExist] : []));
    expect(asked(await agent(id))).toEqual([false]);
    await ask(await read(id), 'restarting', new Date());
    expect(asked(await agent(id))).toEqual([true]);
    await ask(await read(id), 'restarting', new Date());
    const actions = await agent(id, (action) =>
      action.case === 'ensureVolume' ? 'the volume is not on the server any more' : undefined,
    );
    // Its container is left alone: an empty one would hide that the data is gone.
    expect(kinds(actions)).toEqual(['ensureNetwork', 'pullImage', 'ensureVolume']);
    expect(await read(id)).toMatchObject({
      state: 'failed',
      failure: expect.stringMatching(/no longer has the volume of this database/) as string,
    });
    const made = await auditLog().findMany({
      where: { action: 'volume.made', metadata: { path: ['databaseId'], equals: id } },
    });
    expect(made).toHaveLength(1);
  });

  it('updates it to the newer image, or brings back the one it ran', async () => {
    const id = await created('updated-db');
    await agent(id);
    const { image } = await read(id);
    const older = `postgres:18.6-trixie@sha256:${'a'.repeat(64)}`;
    const update = async () => {
      await admin.query('UPDATE databases SET image = $2 WHERE id = $1', [id, older]);
      const database = await read(id);
      const operation = database.operation + 1;
      const to = { failure: null, operation, image, previousImage: older };
      expect(
        await tenant(() => store().move(database, { ...to, state: 'updating' }, new Date())),
      ).toBe(true);
    };
    const images = (actions: ActionRequest['action'][]) =>
      actions.flatMap((action) =>
        action.case === 'createContainer' ? [action.value.spec?.imageRef.slice(-64)] : [],
      );
    await update();
    expect(images(await agent(id))).toEqual([image.slice(-64)]);
    expect(await read(id)).toMatchObject({
      state: 'running',
      image,
      previousImage: null,
      updateFailure: null,
    });

    await update();
    let refused = 0;
    const actions = await agent(id, (action) =>
      action.case === 'startContainer' && refused++ === 0 ? 'the action failed' : undefined,
    );
    expect(images(actions)).toEqual([image.slice(-64), 'a'.repeat(64)]);
    expect(await read(id)).toMatchObject({
      state: 'running',
      failure: null,
      image: older,
      previousImage: null,
      updateFailure: expect.stringMatching(/The container was not started/) as string,
    });

    // Neither one runs: the next start tries the one that did.
    await update();
    await agent(id, (action) =>
      action.case === 'startContainer' ? 'the action failed' : undefined,
    );
    expect(await read(id)).toMatchObject({
      state: 'failed',
      image: older,
      previousImage: null,
      failure: expect.stringMatching(/previous version did not come back either/) as string,
    });
    const events = await auditLog().findMany({
      where: { targetType: 'database', targetId: id },
      orderBy: { id: 'asc' },
    });
    expect(events.map((event) => event.action)).toEqual([
      'database.running',
      'database.updated',
      'database.update_undone',
      'database.failed',
    ]);
  });

  it('keeps no password in the queue once the server has answered', async () => {
    const rows = await admin.query<{ id: string }>(
      "SELECT id FROM agent_actions WHERE kind = 'configureDatabase' AND state = 'succeeded'",
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const { id } of rows.rows) {
      const key = (
        await admin.query<{ idempotency_key: string }>(
          'SELECT idempotency_key FROM agent_actions WHERE id = $1',
          [id],
        )
      ).rows[0]?.idempotency_key;
      const record = await tenant(() =>
        fixture.app
          .get<AgentActionStore>(AGENT_ACTION_STORE)
          .findByKey(fixture.organizationId, nodeId, key),
      );
      const request = fromBinary(ActionRequestSchema, record?.payload ?? new Uint8Array());
      expect(request.action.value).toMatchObject({ logins: [{ name: 'app', password: '' }] });
    }
  });

  it('says why a creation failed, keeps what it made, and starts it again from there', async () => {
    const id = await created('failed-db');
    const actions = await agent(id, (action) =>
      action.case === 'pullImage' ? 'registry unreachable from the server' : undefined,
    );
    expect(kinds(actions)).toEqual(['ensureNetwork', 'pullImage']);
    const failed = await read(id);
    expect(failed).toMatchObject({
      state: 'failed',
      failure: expect.stringMatching(/could not reach the registry/) as string,
    });
    const [event] = await auditLog().findMany({
      where: { action: 'database.failed', targetId: id },
    });
    expect(event.metadata).toMatchObject({ from: 'creating', reason: failed.failure });
    // Its name, its room on the server and its volume stay its own.
    expect(
      (await admin.query('SELECT 1 FROM allocations WHERE database_id = $1', [id])).rowCount,
    ).toBe(1);
    await ask(failed, 'starting', new Date());
    expect(kinds(await agent(id))).toEqual(MADE);
    expect(await read(id)).toMatchObject({ state: 'running', failure: null, operation: 2 });
  });

  it('ends an operation its server never answered, without the server', async () => {
    const id = await created('away-db');
    const asked = new Date();
    expect(await run(id, asked)).toBe('wait');
    const late = new Date(asked.getTime() + 31 * 60_000);
    expect(await run(id, new Date(late.getTime() - 5 * 60_000))).toBe('wait');
    expect(await run(id, late)).toBe('done');
    expect(await read(id)).toMatchObject({
      state: 'failed',
      failure: expect.stringMatching(/did not answer in time/) as string,
    });
  });

  it('moves from the state it was read in only', async () => {
    const id = await created('raced-db');
    const database = await read(id);
    expect(await ask(database, 'stopping', new Date())).toBe(true);
    expect(await ask(database, 'stopping', new Date())).toBe(false);
    await agent(id);
    expect((await read(id)).state).toBe('stopped');
  });

  it('goes on while its organization is suspended, and fails with its server', async () => {
    const id = await created('suspended-db');
    await admin.query(
      "UPDATE organizations SET suspension_reason = 'abuse', suspended_at = now() WHERE id = $1",
      [fixture.organizationId],
    );
    try {
      expect(kinds(await agent(id))).toEqual(MADE);
    } finally {
      await admin.query(
        'UPDATE organizations SET suspension_reason = NULL, suspended_at = NULL WHERE id = $1',
        [fixture.organizationId],
      );
    }
    await ask(await read(id), 'restarting', new Date());
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [nodeId]);
    expect(await run(id)).toBe('done');
    expect((await read(id)).failure).toMatch(/server .* was removed/);
  });
});
