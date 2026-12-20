import { create, fromBinary } from '@bufbuild/protobuf';
import {
  ActionRequestSchema,
  ActionUpdateSchema,
  BackupVolumeSchema,
  OperationState,
  RemoveVolumeSchema,
} from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import type { TenantActor } from '../../testing/tenant-personas';
import { parseConfirmationToken } from '../confirmations/domain/confirmation-token';
import { AgentActions } from '../fleet/application/agent-actions';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';

interface Listed {
  readonly items: readonly {
    readonly id: string;
    readonly removal: { readonly state: string; readonly reason: string | null } | null;
  }[];
}

/** ADR 0038, section 8 (M5.0e): the data of a volume is deleted on its own confirmation only. */
describe('the removal of volumes over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let applicationId: string;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'files',
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
        },
      })
      .expect(201);
    applicationId = (application.body as { id: string }).id;
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });
  let server = 0;
  beforeEach(async () => {
    await fixture.prisma.identityThrottle.deleteMany();
    nodeId = await enrollTestNode(fixture, {
      name: `edge-${String(++server)}`,
      facts: { hostname: 'edge.example.com' },
    });
    // Connected for as long as a test takes.
    await admin.query(
      "UPDATE nodes SET last_heartbeat_at = now() + interval '10 minutes' WHERE id = $1",
      [nodeId],
    );
  });

  /** A detached volume unless told otherwise, as one left by a deleted application. */
  async function volume(
    name: string,
    overrides: Readonly<Record<string, unknown>> = {},
  ): Promise<{ id: string; dockerName: string }> {
    const id = uuidv7();
    const dockerName = `sk-vol-${id.slice(-12)}-${name}`;
    const now = new Date();
    await insertRow(admin, 'volumes', {
      id,
      organization_id: fixture.organizationId,
      project_id: fixture.projectId,
      environment_id: fixture.environmentId,
      node_id: nodeId,
      name,
      docker_name: dockerName,
      size_bytes: 5 * 2 ** 30,
      detached_at: now,
      created_at: now,
      updated_at: now,
      ...overrides,
    });
    return { id, dockerName };
  }
  const path = (id: string) => `${fixture.environment}/volumes/${id}/remove`;
  const confirmation = (id: string, name: string, actor: TenantActor = 'owner') =>
    fixture.post(`${fixture.root}/confirmations`, actor, {
      action: 'volume.remove',
      target: id,
      name,
    });
  async function confirmed(id: string, name: string, actor: TenantActor = 'owner') {
    return ((await confirmation(id, name, actor).expect(201)).body as { token: string }).token;
  }
  const remove = (id: string, token: string, actor: TenantActor = 'owner') =>
    fixture.post(path(id), actor, { confirmation: token });
  const listed = async () =>
    (await fixture.get(`${fixture.environment}/volumes`, 'environmentViewer').expect(200))
      .body as Listed;
  const removalOf = async (id: string) =>
    (await listed()).items.find((item) => item.id === id)?.removal;
  const audited = async (id: string) =>
    (
      await auditLog().findMany({
        where: { targetType: 'volume', targetId: id },
        orderBy: { id: 'asc' },
      })
    ).map((event) => [event.action, event.actorKind, event.metadata] as const);
  /** The server's answer to an action. */
  const answer = (actionId: string, state: OperationState, error = '') =>
    fixture.app
      .get(AgentActions)
      .record(
        { organizationId: fixture.organizationId, nodeId, serial: '' },
        create(ActionUpdateSchema, { actionId, state, step: 'remove', attempts: 1, error }),
      );

  it('asks the server once, with a confirmation of its own, and forgets the volume once it is gone', async () => {
    const { id, dockerName } = await volume('uploads');
    const other = await volume('cache');
    // The exact name, and nothing close to it.
    for (const name of ['Uploads', 'uploads ', 'cache', dockerName]) {
      const { body } = await confirmation(id, name).expect(400);
      expect(body).toMatchObject({ code: 'confirmation_name_mismatch' });
    }
    const token = await confirmed(id, 'uploads');
    // For exactly this volume.
    await remove(other.id, token)
      .expect(400)
      .expect(({ body }) => {
        expect(body).toMatchObject({ code: 'confirmation_rejected' });
      });
    const { actionId } = (await remove(id, token).expect(202)).body as { actionId: string };
    expect(await removalOf(id)).toMatchObject({ state: 'requested', reason: null });
    expect(await removalOf(other.id)).toBeNull();

    // What the server gets: the volume in Docker, and a token that says the same and expires first.
    const store = fixture.app.get<AgentActionStore>(AGENT_ACTION_STORE);
    const { rows } = await admin.query<{ idempotency_key: string; deadline: Date }>(
      "SELECT idempotency_key, deadline FROM agent_actions WHERE kind = 'removeVolume' AND node_id = $1",
      [nodeId],
    );
    expect(rows).toHaveLength(1);
    const queued = await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(fixture.organizationId, () =>
        store.findByKey(fixture.organizationId, nodeId, rows[0]?.idempotency_key ?? ''),
      );
    const { action } = fromBinary(ActionRequestSchema, queued?.payload ?? new Uint8Array());
    if (action.case !== 'removeVolume') throw new Error('not a removal');
    expect(action.value.name).toBe(dockerName);
    expect(action.value.confirmationToken).not.toBe(token);
    const claims = parseConfirmationToken(action.value.confirmationToken)?.claims;
    expect(claims).toMatchObject({
      org: fixture.organizationId,
      action: 'volume.remove',
      target: dockerName,
      sub: fixture.actors.owner.id,
    });
    expect((claims?.exp ?? 0) * 1000).toBe(rows[0]?.deadline.getTime());

    // Asked twice, with the same token or a new one: still one removal.
    const twice = await remove(id, token).expect(409);
    expect(twice.body).toMatchObject({ code: 'volume_removal_requested' });
    await remove(id, await confirmed(id, 'uploads')).expect(409);

    await answer(actionId, OperationState.RUNNING);
    expect(await removalOf(id)).toMatchObject({ state: 'requested' });
    await answer(actionId, OperationState.SUCCEEDED);
    expect((await listed()).items.map((item) => item.id)).not.toContain(id);
    // Told again, as after a reconnection.
    await answer(actionId, OperationState.SUCCEEDED);
    const common = { name: 'uploads', nodeId, applicationId: null, databaseId: null };
    expect(await audited(id)).toEqual([
      [
        'volume.removal_requested',
        'user',
        expect.objectContaining({
          ...common,
          actionId,
          confirmationId: parseConfirmationToken(token)?.claims.jti,
        }),
      ],
      ['volume.removed', 'node', expect.objectContaining({ ...common, dataRemoved: true })],
    ]);
    await remove(id, token).expect(404);
  });

  it('keeps the volume and says why when the server could not, then takes a new confirmation', async () => {
    const { id } = await volume('uploads');
    const token = await confirmed(id, 'uploads');
    const { actionId } = (await remove(id, token).expect(202)).body as { actionId: string };
    await answer(
      actionId,
      OperationState.COMPENSATED,
      'a container on the server still uses the volume',
    );
    expect(await removalOf(id)).toMatchObject({ state: 'failed', reason: 'volume_in_use' });
    // The first one is spent.
    expect((await remove(id, token).expect(400)).body).toMatchObject({
      code: 'confirmation_rejected',
    });
    const again = await remove(id, await confirmed(id, 'uploads')).expect(202);
    // Nobody heard of it in time: failed here, although the server may still say it did it.
    const late = (again.body as { actionId: string }).actionId;
    await admin.query(
      "UPDATE agent_actions SET deadline = now() - interval '1 second' WHERE id = $1",
      [late],
    );
    expect(await removalOf(id)).toMatchObject({ state: 'failed', reason: 'deadline_exceeded' });
    await answer(late, OperationState.SUCCEEDED);
    expect(await removalOf(id)).toBeUndefined();
  });

  it('leaves alone a volume whose removal it did not ask, as a database asks for its own', async () => {
    const { id, dockerName } = await volume('data');
    const { id: actionId } = await fixture.app.get(AgentActions).enqueue({
      organizationId: fixture.organizationId,
      nodeId,
      idempotencyKey: 'db:test:remove',
      action: { case: 'removeVolume', value: create(RemoveVolumeSchema, { name: dockerName }) },
      deadline: new Date(Date.now() + 60_000),
      actor: { kind: 'system' },
    });
    await answer(actionId, OperationState.SUCCEEDED);
    expect(await removalOf(id)).toBeNull();
    expect(await audited(id)).toEqual([]);
  });

  it('refuses a volume that is used, copied, or out of reach', async () => {
    const refused = async (id: string, name: string, code: string) => {
      const token = await confirmed(id, name);
      const { body } = await remove(id, token).expect(409);
      expect(body).toMatchObject({ code });
      return token;
    };
    const used = await volume('uploads', { application_id: applicationId, detached_at: null });
    const token = await refused(used.id, 'uploads', 'volume_attached');
    const database = databaseRow(fixture, { name: 'orders' });
    await insertRow(admin, 'databases', database);
    const data = await volume('data', { database_id: database.id, detached_at: null });
    await refused(data.id, 'data', 'volume_attached');

    const copied = await volume('copied');
    await fixture.app.get(AgentActions).enqueue({
      organizationId: fixture.organizationId,
      nodeId,
      idempotencyKey: 'b:test:copy',
      action: {
        case: 'backupVolume',
        value: create(BackupVolumeSchema, { volume: copied.dockerName }),
      },
      deadline: new Date(Date.now() + 60_000),
      actor: { kind: 'system' },
    });
    await refused(copied.id, 'copied', 'volume_being_copied');
    // The copy of one volume holds no other.
    const free = await volume('free');
    await admin.query(
      "UPDATE nodes SET last_heartbeat_at = now() - interval '1 hour' WHERE id = $1",
      [nodeId],
    );
    const unspent = await refused(free.id, 'free', 'server_not_connected');
    await admin.query(
      "UPDATE nodes SET last_heartbeat_at = now() + interval '10 minutes' WHERE id = $1",
      [nodeId],
    );
    // A refusal spends nothing: the same confirmation works once what held it is over.
    await remove(free.id, unspent).expect(202);
    await admin.query('UPDATE volumes SET detached_at = now() WHERE id = $1', [used.id]);
    await remove(used.id, token).expect(202);
    expect((await audited(data.id)).length).toBe(0);
  });

  it('is for those who may delete volumes, in their organization and that environment', async () => {
    const { id } = await volume('uploads');
    const token = await confirmed(id, 'uploads');
    for (const actor of [
      'member',
      'projectDeveloper',
      'environmentViewer',
      'restrictedAdmin',
      'outsider',
    ] as const) {
      await fixture.prisma.identityThrottle.deleteMany();
      await confirmation(id, 'uploads', actor).expect(404);
      await remove(id, token, actor).expect(404);
    }
    await fixture.prisma.identityThrottle.deleteMany();
    // Someone else's confirmation, even another administrator's.
    expect((await remove(id, token, 'admin').expect(400)).body).toMatchObject({
      code: 'confirmation_rejected',
    });
    // Another organization's volume is as unknown as none.
    const foreign = `/api/v1/organizations/${fixture.foreignId}`;
    await fixture
      .post(`${foreign}/confirmations`, 'owner', {
        action: 'volume.remove',
        target: id,
        name: 'uploads',
      })
      .expect(404);
    await remove(uuidv7(), token).expect(404);
    await fixture.post(path('uploads'), 'owner', { confirmation: token }).expect(400);
    await fixture.post(path(id), 'owner', {}).expect(400);
    expect(await removalOf(id)).toBeNull();
  });

  it('forgets the volume of a server that was removed, whose disk keeps the data', async () => {
    const { id } = await volume('uploads');
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [nodeId]);
    const before = await listed();
    expect(before.items.find((item) => item.id === id)).toMatchObject({ serverRemoved: true });
    const answered = await remove(id, await confirmed(id, 'uploads')).expect(202);
    expect(answered.body).toEqual({ actionId: null });
    expect((await audited(id)).map(([action, , metadata]) => [action, metadata])).toEqual([
      ['volume.removed', expect.objectContaining({ dataRemoved: false })],
    ]);
    expect(await removalOf(id)).toBeUndefined();
  });

  it('removes a server only when the request names every volume it stores', async () => {
    const media = await volume('media', { application_id: applicationId, detached_at: null });
    const old = await volume('old');
    const name = `edge-${String(server)}`;
    const token = (
      (
        await fixture
          .post(`${fixture.root}/confirmations`, 'owner', {
            action: 'node.remove',
            target: nodeId,
            name,
          })
          .expect(201)
      ).body as { token: string }
    ).token;
    const removeServer = (volumes?: readonly string[]) =>
      fixture.post(`${fixture.root}/nodes/${nodeId}/remove`, 'owner', {
        confirmation: token,
        ...(volumes ? { volumes } : {}),
      });
    for (const volumes of [undefined, [], [media.id], [media.id, old.id, uuidv7()]]) {
      const { body } = await removeServer(volumes).expect(409);
      expect(body).toMatchObject({
        code: 'node_holds_volumes',
        detail: expect.stringContaining(
          `The server ${name} stores the volumes files/media, old.`,
        ) as string,
      });
    }
    await removeServer(['media', 'old']).expect(400);
    await removeServer([old.id, media.id]).expect(204);
    const [event] = await auditLog().findMany({
      where: { action: 'fleet.node.removed', targetId: nodeId },
    });
    expect(event.metadata).toMatchObject({
      volumes: [
        { id: media.id, name: 'media', owner: 'files' },
        { id: old.id, name: 'old', owner: null },
      ],
    });
  });
});
