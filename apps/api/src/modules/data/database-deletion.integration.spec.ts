import { create } from '@bufbuild/protobuf';
import { type ActionRequest, ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { backupRow, databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import type { TenantActor } from '../../testing/tenant-personas';
import { parseConfirmationToken } from '../confirmations/domain/confirmation-token';
import { AgentActions } from '../fleet/application/agent-actions';

import { DatabaseRuns } from './application/database-runs';

/** ADR 0038, section 8 (M5.1f): a database goes with its data, on its own confirmation only. */
describe('the deletion of a database with PostgreSQL', () => {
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
        cpu_count: 16,
        memory_bytes: 32 * 2 ** 30,
        disk_free_bytes: 100 * 2 ** 30,
        agent_version: '0.1.0',
      },
    });
    await connected("now() + interval '10 minutes'");
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
  });

  const SILENCE = 'no answer';
  const connected = (at: string) => admin.query(`UPDATE nodes SET last_heartbeat_at = ${at}`);
  const path = (id: string) => `${fixture.environment}/databases/${id}`;
  const run = (id: string) =>
    fixture.app.get(DatabaseRuns).run(fixture.organizationId, id, () => new Date());
  /** Plays the server until the operation ends; returns what it was asked. */
  async function agent(
    id: string,
    refuse: (action: ActionRequest['action']) => string | undefined = () => undefined,
  ): Promise<ActionRequest['action'][]> {
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    const seen: ActionRequest['action'][] = [];
    while ((await run(id)) === 'wait')
      for (const { actionId, action } of await fixture.app
        .get(AgentActions)
        .deliverable(identity, new Set())) {
        seen.push(action);
        const error = refuse(action);
        if (error === SILENCE) {
          // The server never answers, and the time it had passes.
          await admin.query(
            "UPDATE agent_actions SET deadline = now() - interval '1 second' WHERE id = $1",
            [actionId],
          );
          continue;
        }
        await fixture.app.get(AgentActions).record(
          identity,
          create(ActionUpdateSchema, {
            actionId,
            // As an agent reports a step it could not do.
            state: error ? OperationState.COMPENSATED : OperationState.SUCCEEDED,
            ...(error ? { error } : {}),
          }),
        );
      }
    return seen;
  }
  async function running(name: string): Promise<string> {
    const created = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name,
        engine: 'postgresql',
        diskBytes: 2 ** 30,
      })
      .expect(201);
    const { id } = created.body as { id: string };
    await agent(id);
    return id;
  }
  const confirmation = (id: string, name: string, actor: TenantActor = 'owner') =>
    fixture.post(`${fixture.root}/confirmations`, actor, {
      action: 'database.delete',
      target: id,
      name,
    });
  async function confirmed(id: string, name: string): Promise<string> {
    return ((await confirmation(id, name).expect(201)).body as { token: string }).token;
  }
  const remove = (id: string, token: string, actor: TenantActor = 'owner') =>
    fixture.post(`${path(id)}/delete`, actor, { confirmation: token });
  const left = async (id: string) => {
    const tables = {
      databases: 'id',
      database_logins: 'database_id',
      allocations: 'database_id',
      volumes: 'database_id',
    };
    const counts: Record<string, number | null> = {};
    for (const [table, column] of Object.entries(tables))
      counts[table] = (
        await admin.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [id])
      ).rowCount;
    return counts;
  };
  const ALL = { databases: 1, database_logins: 1, allocations: 1, volumes: 1 };
  const NONE = { databases: 0, database_logins: 0, allocations: 0, volumes: 0 };
  const audited = async (id: string) =>
    (await auditLog().findMany({ where: { targetId: id }, orderBy: { id: 'asc' } })).map(
      ({ action }) => action,
    );

  it('deletes the container, then the data, then the records, on its own name typed', async () => {
    const id = await running('orders-db');
    const other = await running('other-db');
    for (const name of ['Orders-db', 'orders-db ', 'other-db', 'data'])
      await confirmation(id, name).expect(400);
    const token = await confirmed(id, 'orders-db');
    // For this database alone, and not for a volume.
    await remove(other, token).expect(400);
    const asked = await remove(id, token).expect(202);
    expect(asked.body).toEqual({ deletesData: true });
    expect((await fixture.get(path(id)).expect(200)).body).toMatchObject({ state: 'deleting' });
    // Spent, and nothing else is asked of it meanwhile.
    expect((await remove(id, token).expect(409)).body).toMatchObject({ code: 'database_busy' });
    expect(await left(id)).toEqual(ALL);

    const volume = `sk-vol-${id.slice(-12)}-data`;
    const actions = await agent(id);
    expect(actions.map(({ case: kind }) => kind)).toEqual([
      'stopContainer',
      'removeContainer',
      'removeVolume',
    ]);
    const [, container, erase] = actions;
    expect(container.value).toMatchObject({ removeVolumes: false, confirmationToken: '' });
    expect(erase.value).toMatchObject({ name: volume });
    // The server's own confirmation names that volume, for five minutes.
    const signed = erase.case === 'removeVolume' ? erase.value.confirmationToken : '';
    expect(signed).not.toBe(token);
    const claims = parseConfirmationToken(signed)?.claims;
    expect(claims).toMatchObject({ action: 'volume.remove', target: volume });
    expect((claims?.exp ?? 0) - (claims?.iat ?? 0)).toBe(300);

    await fixture.get(path(id)).expect(404);
    expect(await left(id)).toEqual(NONE);
    expect(await left(other)).toEqual(ALL);
    expect((await audited(id)).slice(-2)).toEqual([
      'database.delete_requested',
      'database.deleted',
    ]);
    const [event] = await auditLog().findMany({
      where: { targetId: id, action: 'database.deleted' },
    });
    expect(event.metadata).toMatchObject({ name: 'orders-db', volume, dataRemoved: true });
    const everything = JSON.stringify(await auditLog().findMany());
    for (const secret of [token, signed]) expect(everything).not.toContain(secret);
    // Its name is free again.
    await running('orders-db');
  });

  it('keeps every record while the data is there, and says what is left', async () => {
    const id = await running('kept-db');
    await remove(id, await confirmed(id, 'kept-db')).expect(202);
    await agent(id, (action) =>
      action.case === 'removeVolume'
        ? 'a container on the server still uses the volume'
        : undefined,
    );
    expect((await fixture.get(path(id)).expect(200)).body).toMatchObject({
      state: 'failed',
      failure:
        'The data is still there. Its volume was not deleted: a container on the server still uses the volume. Delete the database again, or start it.',
    });
    expect(await left(id)).toEqual(ALL);
    // It starts again on its data, which must be there.
    await fixture.post(`${path(id)}/start`, 'owner', {}).expect(200);
    const started = await agent(id);
    expect(started.find(({ case: kind }) => kind === 'ensureVolume')?.value).toMatchObject({
      mustExist: true,
    });
    expect((await fixture.get(path(id)).expect(200)).body).toMatchObject({ state: 'running' });

    // Its server goes silent: before the last step the data is there, and after it nobody knows.
    for (const [step, words] of [
      ['stopContainer', /^The data is still there\. Its container was not stopped: the server did/],
      ['removeVolume', /^The server did not say in time whether the data is gone/],
    ] as const) {
      await remove(id, await confirmed(id, 'kept-db')).expect(202);
      const asked = await agent(id, (action) => (action.case === step ? SILENCE : undefined));
      expect(asked.at(-1)?.case).toBe(step);
      expect((await fixture.get(path(id)).expect(200)).body).toMatchObject({
        state: 'failed',
        failure: expect.stringMatching(words) as string,
      });
    }
    // The confirmation for the server does not outlive its deletion.
    const kept = await admin.query(
      'SELECT 1 FROM databases WHERE removal_confirmation_enc IS NOT NULL',
    );
    expect(kept.rowCount).toBe(0);
    // Asked again, once more confirmed.
    await remove(id, await confirmed(id, 'kept-db')).expect(202);
    await agent(id);
    expect(await left(id)).toEqual(NONE);
  });

  it('asks to confirm again once the five minutes have passed, with the volume untouched', async () => {
    const id = await running('slow-db');
    const late = () => new Date(Date.now() + 5 * 60_000);
    const runs = fixture.app.get(DatabaseRuns);
    const answered = () =>
      admin.query(
        "UPDATE agent_actions SET state = 'succeeded', completed_at = now() WHERE idempotency_key LIKE $1 AND state = 'queued'",
        [`db:${id}:%`],
      );
    const confirmations = async () =>
      (
        await admin.query<{ text: string }>(
          "SELECT encode(removal_confirmation_enc, 'escape') AS text FROM databases WHERE removal_confirmation_enc IS NOT NULL",
        )
      ).rows.map(({ text }) => text);
    // Its container was long to stop; then it is gone too, and only the volume is left.
    for (const steps of [1, 2]) {
      await remove(id, await confirmed(id, 'slow-db')).expect(202);
      for (let step = 0; step < steps; step++) {
        expect(await run(id)).toBe('wait');
        await answered();
      }
      // Kept encrypted meanwhile: in clear, a token starts with its header.
      const [kept, ...others] = await confirmations();
      expect(others).toEqual([]);
      expect(kept).not.toContain('eyJ');
      expect(await runs.run(fixture.organizationId, id, late)).toBe('done');
      expect((await fixture.get(path(id)).expect(200)).body).toMatchObject({
        state: 'failed',
        failure:
          'The data is still there. The five minutes of the confirmation passed before the volume could be deleted. Delete the database again, with a new confirmation, or start it.',
      });
      // Nothing more happens by itself, and the confirmation is gone.
      expect(await runs.run(fixture.organizationId, id, late)).toBe('done');
      expect(await confirmations()).toEqual([]);
    }
    const asked = await admin.query(
      "SELECT 1 FROM agent_actions WHERE idempotency_key LIKE $1 AND kind = 'removeVolume'",
      [`db:${id}:%`],
    );
    expect(asked.rowCount).toBe(0);
    await remove(id, await confirmed(id, 'slow-db')).expect(202);
    await agent(id);
    expect(await left(id)).toEqual(NONE);
  });

  it('ends without a server that stays away, to be asked again once it is back', async () => {
    const id = await running('away-db');
    for (const step of ['stopContainer', 'removeContainer'] as const) {
      await remove(id, await confirmed(id, 'away-db')).expect(202);
      await agent(id, (action) => (action.case === step ? SILENCE : undefined));
      expect((await fixture.get(path(id)).expect(200)).body).toMatchObject({
        state: 'failed',
        failure: expect.stringMatching(
          /^The data is still there\. .*the server did not answer in time\. Delete the database again, or start it\.$/,
        ) as string,
      });
      expect(
        (await admin.query('SELECT 1 FROM databases WHERE removal_confirmation_enc IS NOT NULL'))
          .rowCount,
      ).toBe(0);
    }
    // Once it is back, what it was asked may be sent for it to undo, with a deadline that passed:
    // an agent starts nothing after it (#484), which would stop a database started since.
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    const sent = await fixture.app.get(AgentActions).deliverable(identity, new Set());
    for (const { deadlineUnixMs } of sent) expect(Number(deadlineUnixMs)).toBeLessThan(Date.now());
    await remove(id, await confirmed(id, 'away-db')).expect(202);
    await agent(id);
    expect(await left(id)).toEqual(NONE);
  });

  it('is refused while an application uses it, a copy runs or its server is away', async () => {
    const id = await running('used-db');
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'web',
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
          databases: [{ ref: 'used-db', env: 'DATABASE_URL' }],
        },
      })
      .expect(201);
    const application = (created.body as { id: string }).id;
    // Naming it in a configuration nobody deployed holds nothing back.
    const token = await confirmed(id, 'used-db');
    const deployed = await fixture
      .post(`${fixture.environment}/applications/${application}/deployments`, 'owner', {})
      .expect(201);
    const inUse = async () => {
      const refused = await remove(id, token).expect(409);
      expect(refused.body).toMatchObject({
        code: 'database_in_use',
        detail: expect.stringMatching(/^These applications use this database: web\./) as string,
        details: { applications: [{ id: application, name: 'web' }] },
      });
    };
    // A deployment under way, then a replica that serves.
    await inUse();
    const { release, deployment } = deployed.body as Record<
      'release' | 'deployment',
      { id: string }
    >;
    await admin.query(
      "UPDATE deployments SET state = 'succeeded', finished_at = now() WHERE id = $1",
      [deployment.id],
    );
    const now = new Date();
    const replica = uuidv7();
    await insertRow(admin, 'allocations', {
      id: replica,
      organization_id: fixture.organizationId,
      application_id: application,
      release_id: release.id,
      node_id: nodeId,
      replica: 0,
      container: 'sk-web-0',
      port: 80,
      cpu_millis: 100,
      memory_bytes: 2 ** 20,
      state: 'placed',
      created_at: now,
      updated_at: now,
    });
    await inUse();
    await admin.query("UPDATE allocations SET state = 'stopped' WHERE id = $1", [replica]);

    // From the moment it is asked for, before its server copies anything.
    const backup = backupRow(databaseRow(fixture, { id }), {
      state: 'starting',
      upload_id: null,
      ended_at: null,
    });
    await insertRow(admin, 'backups', backup);
    expect((await remove(id, token).expect(409)).body).toMatchObject({ code: 'copy_running' });
    await admin.query("UPDATE backups SET state = 'cancelled', ended_at = now()");
    await connected("now() - interval '1 hour'");
    expect((await remove(id, token).expect(409)).body).toMatchObject({
      code: 'server_not_connected',
    });
    await connected("now() + interval '10 minutes'");
    // None of these refusals spent the confirmation.
    await remove(id, token).expect(202);
    await agent(id);
    expect(await left(id)).toEqual(NONE);
  });

  it('needs database.delete, which developers do not have', async () => {
    const id = await running('guarded-db');
    for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const) {
      await confirmation(id, 'guarded-db', actor).expect(404);
      await remove(id, await confirmed(id, 'guarded-db'), actor).expect(404);
    }
    await remove(id, 'not-a-token').expect(400);
    expect(await left(id)).toEqual(ALL);
  });

  it('only forgets a database whose server was removed, and says that its data stays', async () => {
    const id = await running('lost-db');
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [nodeId]);
    const forgotten = await remove(id, await confirmed(id, 'lost-db')).expect(202);
    expect(forgotten.body).toEqual({ deletesData: false });
    expect(await left(id)).toEqual(NONE);
    const [event] = await auditLog().findMany({
      where: { targetId: id, action: 'database.deleted' },
    });
    expect(event.metadata).toMatchObject({ dataRemoved: false });
  });
});
