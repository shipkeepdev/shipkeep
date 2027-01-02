import {
  create,
  fromBinary,
  type MessageInitShape,
  toBinary,
  toJsonString,
} from '@bufbuild/protobuf';
import { ActionRequestSchema, ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { EnvelopeService } from '../../platform/crypto/envelope.service';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { AgentActions } from './application/agent-actions';
import { ActionSecretsWorker } from './infrastructure/action-secrets-worker';

const VALUE = 'fake-secret-value-0123456789';
type Action = MessageInitShape<typeof ActionRequestSchema>['action'];

const CONTAINER: Action = {
  case: 'createContainer',
  value: {
    spec: {
      name: 'sk-api-1',
      secrets: [{ name: 'API_KEY', version: 3, value: new TextEncoder().encode(VALUE) }],
    },
  },
};

/** SPEC section 9: a finished action keeps no secret, whichever release queued it. */
describe('the secrets of finished actions with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let actions: AgentActions;
  let admin: Client;
  let nodeId: string;
  let sequence = 0;

  const server = (hostname: string) =>
    enrollTestNode(fixture, {
      facts: { hostname, architecture: 'amd64', cpu_count: 2, memory_bytes: 2 ** 32 },
    });

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    actions = fixture.app.get(AgentActions);
    nodeId = await server('edge-secrets.example.com');
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await fixture.close();
  });

  const queued = async (action: Action, on = nodeId) => {
    const { id } = await actions.enqueue({
      organizationId: fixture.organizationId,
      nodeId: on,
      idempotencyKey: `secrets:${String(++sequence)}`,
      action: create(ActionRequestSchema, { action }).action,
      deadline: new Date(Date.now() + 3600_000),
      actor: { kind: 'system' },
    });
    return id;
  };
  /** As an earlier release left it: ended, and whole. */
  const endedBefore = (id: string, state = 'succeeded', createdAt = new Date()) =>
    admin.query(
      'UPDATE agent_actions SET state = $2, created_at = $3, completed_at = now() WHERE id = $1',
      [id, state, createdAt],
    );
  const stored = async (id: string) => {
    const { rows } = await admin.query<{ payload_enc: Buffer; holds_secrets: boolean }>(
      'SELECT payload_enc, holds_secrets FROM agent_actions WHERE id = $1',
      [id],
    );
    const row = rows.at(0);
    if (!row) throw new Error('no such action');
    const payload = await fixture.app
      .get(EnvelopeService)
      .decryptFor(`organization:${fixture.organizationId}`, `agent_action:${id}`, row.payload_enc);
    const request = fromBinary(ActionRequestSchema, payload);
    return {
      holds: row.holds_secrets,
      whole: payload.includes(VALUE),
      text: toJsonString(ActionRequestSchema, request),
    };
  };

  it('leave with the answer of the server, and an action without any is known as such', async () => {
    const id = await queued(CONTAINER);
    const plain = await queued({ case: 'startContainer', value: { containerId: 'sk-api-1' } });
    expect(await stored(id)).toMatchObject({ holds: true, whole: true });
    expect(await stored(plain)).toMatchObject({ holds: false });
    await actions.record(
      { organizationId: fixture.organizationId, nodeId, serial: '' },
      create(ActionUpdateSchema, { actionId: id, state: OperationState.SUCCEEDED }),
    );
    const kept = await stored(id);
    expect(kept).toMatchObject({ holds: false, whole: false });
    expect(kept.text).toContain('{"name":"API_KEY","version":3}');
  });

  it('leave the actions that an earlier release kept whole, and no other', async () => {
    const ended = await queued(CONTAINER);
    await endedBefore(ended);
    const neverRan = await queued(CONTAINER);
    await endedBefore(neverRan, 'expired');
    await admin.query(`UPDATE agent_actions SET error = 'action deadline exceeded' WHERE id = $1`, [
      neverRan,
    ]);
    const running = await queued(CONTAINER);
    const unanswered = await queued(CONTAINER);
    await endedBefore(unanswered, 'expired');

    await actions.forgetFinished();
    for (const id of [ended, neverRan])
      expect(await stored(id)).toMatchObject({ holds: false, whole: false });
    // Its server may still be sent these, whole.
    for (const id of [running, unanswered])
      expect(await stored(id)).toMatchObject({ holds: true, whole: true });
    expect(await actions.forgetFinished()).toEqual({ forgotten: 0, unreadable: 0, failed: 0 });
  });

  it('leave every action of a server that was removed, answered or not', async () => {
    const gone = await server('edge-secrets-gone.example.com');
    const running = await queued(CONTAINER, gone);
    const unanswered = await queued(CONTAINER, gone);
    await endedBefore(unanswered, 'expired');
    await admin.query(`UPDATE nodes SET status = 'removed' WHERE id = $1`, [gone]);
    await actions.forgetFinished();
    for (const id of [running, unanswered])
      expect(await stored(id)).toMatchObject({ holds: false, whole: false });
  });

  it('leave a build to its deployment for a day, which revokes its Git token', async () => {
    const build: Action = {
      case: 'buildImage',
      value: { repoUrl: 'https://github.com/acme/api', gitToken: VALUE },
    };
    const recent = await queued(build);
    await endedBefore(recent);
    const old = await queued(build);
    await endedBefore(old, 'failed', new Date(Date.now() - 25 * 3600_000));
    await actions.forgetFinished();
    expect(await stored(recent)).toMatchObject({ holds: true, whole: true });
    expect(await stored(old)).toMatchObject({ holds: false, whole: false });
  });

  it('do not come back with an answer repeated while the Git token of a build is cleared', async () => {
    const id = await queued({
      case: 'buildImage',
      value: { repoUrl: 'https://github.com/acme/api', gitToken: VALUE },
    });
    const answer = () =>
      actions.record(
        { organizationId: fixture.organizationId, nodeId, serial: '' },
        create(ActionUpdateSchema, { actionId: id, state: OperationState.SUCCEEDED }),
      );
    await answer();
    expect(await stored(id)).toMatchObject({ holds: true, whole: true });

    const cleared = await fixture.app
      .get(EnvelopeService)
      .encryptFor(
        `organization:${fixture.organizationId}`,
        `agent_action:${id}`,
        Buffer.from(
          toBinary(
            ActionRequestSchema,
            create(ActionRequestSchema, { action: { case: 'buildImage', value: {} } }),
          ),
        ),
      );
    // As the deployment clears it, its transaction still open when the same answer comes again.
    await admin.query('BEGIN');
    await admin.query(
      'UPDATE agent_actions SET payload_enc = $2, holds_secrets = false WHERE id = $1',
      [id, cleared],
    );
    const { rows } = await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const again = answer();
    try {
      await vi.waitFor(async () => {
        const blocked = await admin.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))',
          [rows.at(0)?.pid],
        );
        expect(blocked.rowCount).toBe(1);
      }, 5_000);
    } finally {
      await admin.query('COMMIT');
      await again;
    }
    expect(await stored(id)).toMatchObject({ holds: false, whole: false });
  });

  it('leave the others when one cannot be decrypted, and the worker does it at start', async () => {
    const [damaged, next] = [await queued(CONTAINER), await queued(CONTAINER)];
    for (const id of [damaged, next]) await endedBefore(id);
    // Another action's payload: a ciphertext opens only where it was written.
    await admin.query(
      `UPDATE agent_actions SET payload_enc = (SELECT payload_enc FROM agent_actions WHERE id = $2)
       WHERE id = $1`,
      [damaged, next],
    );
    await fixture.app.get(ActionSecretsWorker).start();
    await vi.waitFor(async () => {
      expect((await stored(next)).holds).toBe(false);
    }, 20_000);
    expect(await stored(next)).toMatchObject({ whole: false });
    expect(await actions.forgetFinished()).toEqual({ forgotten: 0, unreadable: 1, failed: 0 });
  });
});
