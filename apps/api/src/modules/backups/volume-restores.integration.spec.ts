import { create, fromBinary, type MessageInitShape } from '@bufbuild/protobuf';
import { Secret } from '@shipkeep/domain';
import {
  type ActionRequest,
  ActionRequestSchema,
  type ActionResultSchema,
  ActionUpdateSchema,
  OperationState,
} from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { storedTarget } from '../../testing/backed-up-database';
import { backupRow, databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';
import type { TenantActor } from '../../testing/tenant-personas';
import { DeploymentPipeline } from '../deployments/application/deployment-pipeline';
import { AgentActions } from '../fleet/application/agent-actions';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';
import { TransferSigning } from '../fleet/application/transfer-signing';

import { BACKUP_STORAGE, BACKUP_STORE, type BackupStore } from './application/ports';
import { ofVolume } from './domain/backup';

const MiB = 2 ** 20;
const IDENTITY = 'AGE-SECRET-KEY-PQ-1FAKE';

interface Volume {
  readonly id: string;
  readonly name: string;
  readonly node_id: string;
  readonly docker_name: string;
  readonly detached: boolean;
}
interface Restore {
  readonly volumeName: string;
  readonly volumeId: string | null;
  readonly state: string;
  readonly failure: string | null;
  readonly deploymentId: string | null;
}
interface Asked {
  readonly deployment: { readonly id: string; readonly trigger: string; readonly state: string };
  readonly restores: Restore[];
}

/**
 * Volumes restored in place, on their server or on another one (ADR 0038, section 7, M5.3d), with
 * the real pipeline, PostgreSQL and the restricted runtime role. The servers are played here.
 */
describe('the restore of an application’s volumes with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let targetId: string;
  let here: string;
  let there: string;
  let count = 0;
  /** The time of each pass of a deployment: a test that depends on the day sets it. */
  let clock = () => new Date();

  beforeAll(async () => {
    fixture = await tenantHttpFixture([
      { token: BACKUP_STORAGE, value: new MemoryBackupStorage() },
    ]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const server = (name: string) =>
      enrollTestNode(fixture, {
        name,
        facts: {
          architecture: 'amd64',
          cpu_count: 64,
          memory_bytes: 2 ** 38,
          hostname: name,
          agent_version: 'dev',
        },
      });
    here = await server('edge-a');
    there = await server('edge-b');
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() + interval '30 days'");
    targetId = await storedTarget(fixture);
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    clock = () => new Date();
    await fixture.prisma.identityThrottle.deleteMany();
  });

  const config = (name: string) => ({
    version: 1,
    name,
    build: { type: 'image', image: `ghcr.io/acme/files@sha256:${'c'.repeat(64)}` },
    run: { port: 3000, healthcheck: { path: '/' } },
    release: { command: ['migrate'] },
    domains: [`${name}.example.com`],
    volumes: [
      { name: 'data', path: '/data', size: '1Gi', backup: { schedule: '0 3 * * *' } },
      { name: 'cache', path: '/cache', size: '2Gi' },
    ],
  });
  /** An application that runs on edge-a, with its two volumes. */
  async function application(): Promise<{ id: string; name: string; path: string }> {
    const name = `files-${String(++count)}`;
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', { config: config(name) })
      .expect(201);
    const { id } = created.body as { id: string };
    const path = `${fixture.environment}/applications/${id}`;
    await admin.query("UPDATE nodes SET status = 'draining' WHERE id = $1", [there]);
    try {
      const queued = await fixture.post(`${path}/deployments`, 'owner', {}).expect(201);
      const { deployment } = queued.body as Pick<Asked, 'deployment'>;
      expect(await finish(path, deployment.id)).toMatchObject({ state: 'succeeded' });
    } finally {
      await admin.query("UPDATE nodes SET status = 'ready' WHERE id = $1", [there]);
    }
    return { id, name, path };
  }
  const volumes = async (applicationId: string) =>
    (
      await admin.query<Volume>(
        `SELECT id, name, node_id, docker_name, detached_at IS NOT NULL AS detached FROM volumes
         WHERE application_id = $1 ORDER BY created_at, name`,
        [applicationId],
      )
    ).rows;
  const named = (all: readonly Volume[], name: string) => {
    const found = all.find((volume) => volume.name === name);
    if (!found) throw new Error(`no volume ${name} among ${all.map((each) => each.name).join()}`);
    return found;
  };
  const tenant = <T>(work: () => Promise<T>) =>
    fixture.database.runTenant(fixture.organizationId, work);

  /** A good backup of 33 MiB of one of its volumes. */
  async function backedUp(
    owner: { readonly id: string; readonly name: string },
    volume: Volume,
    environmentId = fixture.environmentId,
  ): Promise<string> {
    const now = new Date();
    const id = uuidv7();
    await tenant(() =>
      fixture.app.get<BackupStore>(BACKUP_STORE).insert(
        {
          ...ofVolume({
            applicationId: owner.id,
            applicationName: owner.name,
            volumeId: volume.id,
            volumeName: volume.name,
            pause: false,
          }),
          id,
          organizationId: fixture.organizationId,
          projectId: fixture.projectId,
          environmentId,
          diskBytes: 2 ** 30,
          targetId,
          endpoint: 'https://s3.example.com',
          bucket: 'acme-backups',
          objectKey: `shipkeep/volumes/${volume.name}/${id}.tar.age`,
          state: 'succeeded',
          failure: null,
          attempt: 1,
          cancelledAt: null,
          retryAt: null,
          operationId: null,
          actionId: null,
          uploadId: 'u',
          partSizeBytes: 16 * MiB,
          sizeBytes: 33 * MiB,
          sha256: 'b'.repeat(64),
          parts: 3,
          tables: null,
          createdAt: now,
          updatedAt: now,
          endedAt: now,
          scheduled: false,
          scheduleId: null,
          deletedAt: null,
        },
        new Secret('ab'.repeat(32)),
      ),
    );
    return id;
  }

  const confirm = (
    applicationId: string,
    name: string,
    actor: TenantActor = 'owner',
    action = 'volume.restore',
  ) =>
    fixture.post(`${fixture.root}/confirmations`, actor, { action, target: applicationId, name });
  async function ask(
    app: { readonly id: string; readonly name: string; readonly path: string },
    given: Readonly<Record<string, string>>,
    more: object = {},
    actor: TenantActor = 'owner',
  ) {
    const confirmed = await confirm(app.id, app.name, actor).expect(201);
    const { token } = confirmed.body as { token: string };
    return fixture.post(`${app.path}/volumes/restore`, actor, {
      volumes: Object.entries(given).map(([name, backupId]) => ({ name, backupId })),
      confirmation: token,
      ...more,
    });
  }
  const pass = (deploymentId: string) =>
    fixture.app.get(DeploymentPipeline).run(fixture.organizationId, deploymentId, clock);
  /**
   * The servers do what they are asked, until nothing is left or `until` says to stop before an
   * action. `refuse` makes one fail with an error, by its step, or by its
   * whole key when several have the same step.
   */
  async function serve(
    deploymentId: string,
    options: {
      readonly until?: string;
      readonly refuse?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<{ log: string[]; seen: Map<string, ActionRequest> }> {
    const actions = fixture.app.get(AgentActions);
    const log: string[] = [];
    const seen = new Map<string, ActionRequest>();
    for (let round = 0; round < 40; round++) {
      const outcome = await pass(deploymentId);
      let worked = false;
      for (const nodeId of [here, there]) {
        const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
        for (const request of await actions.deliverable(identity, new Set())) {
          const key = request.idempotencyKey.slice(`d:${deploymentId}:`.length);
          if (!request.idempotencyKey.startsWith(`d:${deploymentId}:`)) continue;
          const step = key.split(':')[0];
          seen.set(key, request);
          if (options.until === step) return { log, seen };
          log.push(step);
          worked = true;
          const error = options.refuse?.[key] ?? options.refuse?.[step];
          await actions.record(
            identity,
            create(ActionUpdateSchema, {
              actionId: request.actionId,
              ...(error === undefined
                ? { state: OperationState.SUCCEEDED, result: answer(request.action.case) }
                : { state: OperationState.COMPENSATED, error }),
            }),
          );
        }
      }
      if (outcome === 'done' && !worked) return { log, seen };
    }
    throw new Error(`the deployment did not end: ${log.join()}`);
  }
  async function finish(path: string, deploymentId: string) {
    await serve(deploymentId);
    return (await fixture.get(`${path}/deployments/${deploymentId}`).expect(200)).body as {
      state: string;
      error: string | null;
    };
  }
  const restores = async (path: string) =>
    ((await fixture.get(`${path}/volumes/restores`).expect(200)).body as { items: Restore[] })
      .items;
  /** Why a detached volume is there, as the organization's list of volumes says it. */
  const why = async (volumeId: string | null) =>
    (
      (await fixture.get(`${fixture.root}/volumes`).expect(200)).body as {
        items: { id: string; restore: object | null }[];
      }
    ).items.find(({ id }) => id === volumeId)?.restore;
  const replicas = async (applicationId: string) =>
    (
      await admin.query<{ node_id: string }>(
        "SELECT node_id FROM allocations WHERE application_id = $1 AND state = 'placed'",
        [applicationId],
      )
    ).rows.map(({ node_id: nodeId }) => nodeId);

  it('fills a new volume first, then starts the application on it, and keeps the previous one', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const [cache, data] = ['cache', 'data'].map((name) => named(before, name));
    const backupId = await backedUp(app, data);
    const { status, body } = await ask(app, { data: backupId });
    expect(status).toBe(201);
    const asked = body as Asked;
    expect(asked.deployment).toMatchObject({ trigger: 'restore', state: 'queued' });
    expect(asked.restores).toMatchObject([
      { volumeName: 'data', state: 'restoring', failure: null, deploymentId: asked.deployment.id },
    ]);

    // Until its server has the data, the application runs as before.
    const { log, seen } = await serve(asked.deployment.id, { until: 'page' });
    expect(log).toEqual(['net', 'pull', 'volume', 'volume', 'data']);
    const restore = seen.get('data:data');
    const [next] = (await volumes(app.id)).filter(({ id }) => id === asked.restores[0].volumeId);
    expect(next.name).toMatch(/^data-restored-[0-9a-f]{28,}$/);
    expect(restore?.action).toMatchObject({
      case: 'restoreVolume',
      value: {
        volume: next.docker_name,
        expectedSizeBytes: BigInt(33 * MiB),
        expectedSha256: 'b'.repeat(64),
        confirmationToken: '',
        s3Target: {
          identity: IDENTITY,
          recipient: '',
          firstLine: `shipkeep-backup 1 ${backupId} volume ${'ab'.repeat(32)}`,
        },
      },
    });
    expect(next.docker_name).not.toBe(data.docker_name);
    expect(await restores(app.path)).toMatchObject([{ state: 'switching' }]);
    // Nobody deletes the backup, nor deploys or restores again, meanwhile.
    const again = await ask(app, { data: backupId });
    expect(again.body).toMatchObject({ code: 'deployment_in_progress' });
    const removal = (await confirm(backupId, 'data', 'owner', 'volume_backup.delete').expect(201))
      .body as { token: string };
    const kept = await fixture
      .post(`${fixture.environment}/volume-backups/${backupId}/remove`, 'owner', {
        confirmation: removal.token,
      })
      .expect(409);
    expect(kept.body).toMatchObject({ code: 'backup_restoring' });

    // A detached volume already has the name the previous one would take: it takes another.
    const { rows: numbered } = await admin.query<{ number: number }>(
      'SELECT r.number FROM releases r JOIN deployments d ON d.release_id = r.id WHERE d.id = $1',
      [asked.deployment.id],
    );
    const at = new Date();
    clock = () => at;
    const taken = `data-${at.toISOString().slice(0, 10).replaceAll('-', '')}-${String(numbered[0]?.number)}`;
    await admin.query(
      `INSERT INTO volumes SELECT (json_populate_record(NULL::volumes, (to_json(v)::jsonb ||
         jsonb_build_object('id', $2::text, 'name', $3::text, 'docker_name', 'sk-test-taken',
           'detached_at', now()))::json)).* FROM volumes v WHERE v.id = $1`,
      [data.id, uuidv7(), taken],
    );
    const ended = await serve(asked.deployment.id);
    expect([...log, ...ended.log]).not.toContain('task');
    const created = ended.seen.get('create:0')?.action;
    if (created?.case !== 'createContainer') throw new Error('no container was created');
    expect(mounts(created.value)).toEqual([
      [next.docker_name, '/data'],
      [cache.docker_name, '/cache'],
    ]);
    expect(await restores(app.path)).toMatchObject([{ state: 'succeeded', failure: null }]);
    const after = await volumes(app.id);
    expect(named(after, 'data')).toMatchObject({ id: next.id, detached: false });
    expect(named(after, 'cache')).toMatchObject({ id: cache.id, detached: false });
    const aside = after.find(({ id }) => id === data.id);
    expect(aside).toMatchObject({ detached: true, docker_name: data.docker_name });
    expect(aside?.name).toBe(`${taken}-2`);
    expect(await why(data.id)).toMatchObject({ what: 'replaced', backupId });
    expect(await why(next.id)).toBeNull();
    // Its schedule goes on with the volume the application uses.
    const { rows } = await admin.query('SELECT volume_id FROM backup_schedules');
    expect(rows).toContainEqual({ volume_id: next.id });
    expect(rows).not.toContainEqual({ volume_id: data.id });

    // The key of the target left the queue, and no event has it.
    const { rows: payloads } = await admin.query<{ id: string }>(
      "SELECT id FROM agent_actions WHERE deployment_id = $1 AND kind = 'restoreVolume'",
      [asked.deployment.id],
    );
    expect(payloads).toHaveLength(1);
    const stored = await tenant(() =>
      fixture.app
        .get<AgentActionStore>(AGENT_ACTION_STORE)
        .findByKey(fixture.organizationId, here, `d:${asked.deployment.id}:data:data`),
    );
    const payload = stored && fromBinary(ActionRequestSchema, stored.payload);
    expect(payload?.action).toMatchObject({
      case: 'restoreVolume',
      value: { s3Target: { identity: '', firstLine: '' } },
    });
    const events = await auditLog().findMany({ where: { action: { contains: 'restore' } } });
    expect(events.map(({ action }) => action)).toEqual(
      expect.arrayContaining([
        'application.restore_requested',
        'volume.backup_restore_requested',
        'volume.restore_filled',
        'volume.restored',
      ]),
    );
    expect(JSON.stringify(events)).not.toContain(IDENTITY);
    expect(JSON.stringify(events)).not.toContain('ab'.repeat(32));
  });

  it('moves the application to another server, with every volume it has', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const [cache, data] = ['cache', 'data'].map((name) => named(before, name));
    const given = { data: await backedUp(app, data), cache: await backedUp(app, cache) };
    const alone = await ask(app, { data: given.data }, { serverId: there });
    expect(alone.status).toBe(409);
    expect(alone.body).toMatchObject({
      code: 'volumes_left_behind',
      details: { volumes: ['cache'] },
    });

    const { body } = await ask(app, given, { serverId: there });
    const { deployment } = body as Asked;
    const { seen, log } = await serve(deployment.id);
    expect(log.indexOf('stop')).toBeGreaterThan(log.lastIndexOf('data'));
    expect(seen.get('data:data')?.action.case).toBe('restoreVolume');
    expect(await replicas(app.id)).toEqual([there]);
    const after = await volumes(app.id);
    for (const [name, previous] of [
      ['data', data],
      ['cache', cache],
    ] as const) {
      expect(named(after, name)).toMatchObject({ node_id: there, detached: false });
      expect(after.find(({ id }) => id === previous.id)).toMatchObject({
        node_id: here,
        detached: true,
      });
    }
    // It stays there: the next deployment finds its data.
    const queued = await fixture.post(`${app.path}/deployments`, 'owner', {}).expect(201);
    expect(await finish(app.path, (queued.body as Asked).deployment.id)).toMatchObject({
      state: 'succeeded',
      error: null,
    });
    expect(await replicas(app.id)).toEqual([there]);
  });

  it('brings an application back on another server when its own was lost', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const given = {
      data: await backedUp(app, named(before, 'data')),
      cache: await backedUp(app, named(before, 'cache')),
    };
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [here]);
    try {
      expect((await ask(app, given)).body).toMatchObject({ code: 'restore_needs_server' });
      const { deployment } = (await ask(app, given, { serverId: there })).body as Asked;
      expect(await finish(app.path, deployment.id)).toMatchObject({
        state: 'succeeded',
        error: null,
      });
      expect(await replicas(app.id)).toEqual([there]);
      const after = await volumes(app.id);
      for (const name of ['data', 'cache'])
        expect(named(after, name)).toMatchObject({ node_id: there, detached: false });
      const { rows } = await admin.query(
        'SELECT id FROM agent_actions WHERE node_id = $1 AND idempotency_key LIKE $2',
        [here, `d:${deployment.id}:%`],
      );
      expect(rows).toEqual([]);
    } finally {
      await admin.query("UPDATE nodes SET status = 'ready' WHERE id = $1", [here]);
    }
  });

  it('takes the data of another environment only for whoever may deploy there', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const created = await fixture
      .post(`${fixture.project}/environments`, 'owner', { name: 'elsewhere' })
      .expect(201);
    const elsewhere = (created.body as { id: string }).id;
    const backupId = await backedUp(app, named(before, 'data'), elsewhere);
    const asked = () => ask(app, { data: backupId }, {}, 'environmentAdmin');
    expect((await asked()).body).toMatchObject({ code: 'backup_not_found' });
    // It is a protected environment, as any new one: its developers read it, and deploy nothing.
    const binding = uuidv7();
    const { organizationId, projectId, actors } = fixture;
    const { membershipId } = actors.environmentAdmin;
    await tenant(() =>
      fixture.database.client.roleBinding.create({
        data: {
          id: binding,
          organizationId,
          projectId,
          environmentId: elsewhere,
          membershipId,
          role: 'viewer',
        },
      }),
    );
    const bind = (role: string) =>
      admin.query('UPDATE role_bindings SET role = $2 WHERE id = $1', [binding, role]);
    for (const role of ['viewer', 'developer']) {
      await bind(role);
      expect((await asked()).body).toMatchObject({ code: 'backup_not_found' });
    }
    // Nor does its state show: whether its target is gone is for whoever may deploy there.
    await admin.query('UPDATE backups SET target_id = NULL WHERE id = $1', [backupId]);
    expect((await asked()).body).toMatchObject({ code: 'backup_not_found' });
    await admin.query('UPDATE backups SET target_id = $2 WHERE id = $1', [backupId, targetId]);
    expect(await restores(app.path)).toEqual([]);
    await bind('admin');
    const { status, body } = await asked();
    expect(status).toBe(201);
    const { deployment } = body as Asked;
    expect(await finish(app.path, deployment.id)).toMatchObject({ state: 'succeeded' });
    // The audit log of the environment it comes from says where it went.
    const [left] = await auditLog().findMany({
      where: {
        action: 'volume.backup_restore_requested',
        metadata: { path: ['backupId'], equals: backupId },
      },
    });
    expect(left.metadata).toMatchObject({
      environmentId: elsewhere,
      intoEnvironmentId: fixture.environmentId,
      intoApplicationId: app.id,
    });
  });

  it('changes nothing when it fails, before or after the data is there', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const backupId = await backedUp(app, named(before, 'data'));
    // Its server has no room for both: said by the placement, before anything is asked of it.
    const room = (bytes: number | null) =>
      admin.query(
        `UPDATE nodes SET facts = jsonb_set(facts, '{disk_free_bytes}', $2::jsonb) WHERE id = $1`,
        [here, JSON.stringify(bytes)],
      );
    await room(2 ** 30);
    const { deployment: crowded } = (await ask(app, { data: backupId })).body as Asked;
    expect((await serve(crowded.id)).log).toEqual([]);
    await room(null);
    const { body: full } = await fixture.get(`${app.path}/deployments/${crowded.id}`).expect(200);
    expect(full).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('not enough free disk space') as string,
    });

    for (const [refuse, soiled] of [
      [{ data: 'the archive is cut short, or was changed' }, true],
      [{ volume: 'action failed' }, false],
      [{ health: 'action failed' }, true],
    ] as const) {
      const { body } = await ask(app, { data: backupId });
      const { deployment, restores: made } = body as Asked;
      const { log } = await serve(deployment.id, { refuse });
      const { body: shown } = await fixture
        .get(`${app.path}/deployments/${deployment.id}`)
        .expect(200);
      expect(shown).toMatchObject({ state: 'failed' });
      const step = Object.keys(refuse)[0];
      if (step === 'health') expect(log).toContain('restart');
      else expect(log).not.toContain('stop');
      expect((await restores(app.path))[0]).toMatchObject({
        state: 'failed',
        failure:
          'The deployment that brought the data back failed, and says why. The application runs on the data it had.',
      });
      const { rows } = await admin.query<{ soiled: boolean }>(
        'SELECT soiled FROM restores WHERE deployment_id = $1',
        [deployment.id],
      );
      expect(rows).toEqual([{ soiled }]);
      const after = await volumes(app.id);
      for (const volume of before) expect(after).toContainEqual(volume);
      // What was restored is left detached, for somebody to delete.
      expect(after.find(({ id }) => id === made[0].volumeId)).toMatchObject({ detached: true });
      expect(await why(made[0].volumeId)).toMatchObject({ what: 'failed', backupId });
      const audited = await auditLog().findMany({
        where: { targetType: 'volume', targetId: made[0].volumeId ?? '' },
        orderBy: { id: 'asc' },
      });
      expect(audited.map(({ action }) => action)).toEqual([
        'volume.created',
        ...(step === 'volume' ? [] : ['volume.made']),
        // Its data was all there before the application failed.
        ...(step === 'health' ? ['volume.restore_filled'] : []),
        'volume.detached',
      ]);
      expect(await replicas(app.id)).toEqual([here]);
    }
    // An ordinary deployment runs on the data it always had.
    const queued = await fixture.post(`${app.path}/deployments`, 'owner', {}).expect(201);
    const { seen } = await serve((queued.body as Asked).deployment.id);
    const created = seen.get('create:0')?.action;
    expect(
      created?.case === 'createContainer' && mounts(created.value).map(([source]) => source),
    ).toEqual(['data', 'cache'].map((name) => named(before, name).docker_name));
  });

  it('writes down each volume that got its data, even when another one fails', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const given = {
      data: await backedUp(app, named(before, 'data')),
      cache: await backedUp(app, named(before, 'cache')),
    };
    const { deployment, restores: made } = (await ask(app, given)).body as Asked;
    await serve(deployment.id, {
      refuse: { 'data:cache': 'the archive is cut short, or was changed' },
    });
    expect((await restores(app.path)).map(({ state }) => state)).toEqual(['failed', 'failed']);
    const filled = await auditLog().findMany({
      where: {
        action: 'volume.restore_filled',
        targetId: { in: made.map(({ volumeId }) => volumeId ?? '') },
      },
    });
    expect(filled.map(({ targetId: id }) => id)).toEqual([
      made.find(({ volumeName }) => volumeName === 'data')?.volumeId,
    ]);
  });

  it('keeps the restored data once its release serves, however the deployment ends then', async () => {
    for (const end of ['cancelled', 'failed'] as const) {
      const app = await application();
      const before = await volumes(app.id);
      const backupId = await backedUp(app, named(before, 'data'));
      const { deployment, restores: made } = (await ask(app, { data: backupId })).body as Asked;
      // The new replica serves: what is left is to remove the previous container.
      if (end === 'cancelled') {
        await serve(deployment.id, { until: 'remove' });
        await fixture
          .post(`${app.path}/deployments/${deployment.id}/cancel`, 'owner', {})
          .expect(200);
        await serve(deployment.id);
      } else await serve(deployment.id, { refuse: { remove: 'action failed' } });
      const { body: shown } = await fixture
        .get(`${app.path}/deployments/${deployment.id}`)
        .expect(200);
      expect(shown, end).toMatchObject({ state: end });
      expect((await restores(app.path))[0], end).toMatchObject({ state: 'succeeded' });
      const after = await volumes(app.id);
      expect(named(after, 'data'), end).toMatchObject({ id: made[0].volumeId, detached: false });
      expect(
        after.find(({ id }) => id === named(before, 'data').id),
        end,
      ).toMatchObject({
        detached: true,
      });
      // What the application runs on is backed up, and what it no longer mounts is not.
      const { rows } = await admin.query('SELECT volume_id FROM backup_schedules');
      expect(rows, end).toContainEqual({ volume_id: made[0].volumeId });
      expect(rows, end).not.toContainEqual({ volume_id: named(before, 'data').id });
      // The next deployment runs on the restored data.
      const queued = await fixture.post(`${app.path}/deployments`, 'owner', {}).expect(201);
      const { seen } = await serve((queued.body as Asked).deployment.id);
      const created = seen.get('create:0')?.action;
      expect(
        created?.case === 'createContainer' && mounts(created.value).map(([source]) => source)[0],
        end,
      ).toBe(named(after, 'data').docker_name);
    }
  });

  it('starts a stopped application again on its restored data', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const backupId = await backedUp(app, named(before, 'data'));
    // A deployment that fails, then a stop: the release that served is the one that comes back.
    const broken = await fixture.post(`${app.path}/deployments`, 'owner', {}).expect(201);
    await serve((broken.body as Asked).deployment.id, { refuse: { pull: 'action failed' } });
    const stop = await fixture.post(`${app.path}/stop`, 'owner', {}).expect(201);
    await serve((stop.body as { id: string }).id);
    expect(await replicas(app.id)).toEqual([]);
    const { deployment } = (await ask(app, { data: backupId })).body as Asked;
    expect(await finish(app.path, deployment.id)).toMatchObject({ state: 'succeeded' });
    expect(await replicas(app.id)).toEqual([here]);
    expect(named(await volumes(app.id), 'data').id).not.toBe(named(before, 'data').id);
    // One that was never deployed has no release to start.
    const fresh = await fixture
      .post(`${fixture.environment}/applications`, 'owner', { config: config('never-deployed') })
      .expect(201);
    const { id } = fresh.body as { id: string };
    const never = { id, name: 'never-deployed', path: `${fixture.environment}/applications/${id}` };
    expect((await ask(never, { data: backupId })).body).toMatchObject({
      code: 'application_never_deployed',
    });
  });

  it('is given up like any deployment, and its server then gets no more addresses', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const { body } = await ask(app, { data: await backedUp(app, named(before, 'data')) });
    const { deployment } = body as Asked;
    const { seen } = await serve(deployment.id, { until: 'data' });
    const actionId = seen.get('data:data')?.actionId ?? '';
    const sign = (nodeId: string) =>
      fixture.app
        .get(TransferSigning)
        .sign(
          { organizationId: fixture.organizationId, nodeId, serial: '' },
          { actionId, firstPart: 1, count: 3 },
        );
    expect((await sign(here))?.parts).toHaveLength(3);
    expect(await sign(there)).toBeUndefined();
    await fixture.post(`${app.path}/deployments/${deployment.id}/cancel`, 'owner', {}).expect(200);
    expect(await sign(here)).toBeUndefined();
    await serve(deployment.id);
    expect((await restores(app.path))[0]).toMatchObject({
      state: 'failed',
      failure: expect.stringContaining('was cancelled') as string,
    });
    for (const volume of before) expect(await volumes(app.id)).toContainEqual(volume);
  });

  it('is refused whole when something is missing, and to whoever may not', async () => {
    const app = await application();
    const other = await application();
    const all = await volumes(app.id);
    const backupId = await backedUp(app, named(all, 'data'));
    const databaseBackup = backupRow(databaseRow(fixture, { name: 'gone-db' }), {
      database_id: null,
      target_id: targetId,
    });
    await insertRow(admin, 'backups', databaseBackup);
    for (const [given, more, status, code] of [
      [{ uploads: backupId }, {}, 400, 'volume_not_in_release'],
      [{ data: uuidv7() }, {}, 404, 'backup_not_found'],
      [{ data: databaseBackup.id }, {}, 404, 'backup_not_found'],
      [{ data: backupId }, { serverId: uuidv7() }, 409, 'volumes_left_behind'],
      [{ data: backupId, cache: backupId }, { serverId: uuidv7() }, 404, 'node_not_found'],
      [{ data: backupId }, { confirmation: 'x'.repeat(40) }, 400, 'confirmation_rejected'],
      [{ data: '../../etc' }, {}, 400, undefined],
      [{}, {}, 400, undefined],
    ] as const) {
      const answer = await ask(app, given, more);
      expect([answer.status, code && (answer.body as { code: string }).code]).toEqual([
        status,
        code,
      ]);
    }
    const twice = await ask(
      app,
      {},
      {
        volumes: [
          { name: 'data', backupId },
          { name: 'data', backupId },
        ],
      },
    );
    expect(twice.body).toMatchObject({ code: 'volume_named_twice' });
    // The confirmation is for that application, by its name.
    expect((await confirm(app.id, 'data').expect(400)).body).toMatchObject({
      code: 'confirmation_name_mismatch',
    });
    const { token } = (await confirm(other.id, other.name).expect(201)).body as { token: string };
    const wrong = await ask(app, { data: backupId }, { confirmation: token });
    expect(wrong.body).toMatchObject({ code: 'confirmation_rejected' });
    await confirm(app.id, app.name, 'environmentDeveloper').expect(404);
    const body = { volumes: [{ name: 'data', backupId }], confirmation: token };
    for (const actor of ['environmentDeveloper', 'environmentViewer', 'outsider'] as const)
      await fixture.post(`${app.path}/volumes/restore`, actor, body).expect(404);
    await fixture.get(`${app.path}/volumes/restores`, 'outsider').expect(404);

    await admin.query("UPDATE nodes SET status = 'down' WHERE id = $1", [here]);
    try {
      expect((await ask(app, { data: backupId })).body).toMatchObject({
        code: 'server_unreachable',
      });
    } finally {
      await admin.query("UPDATE nodes SET status = 'ready' WHERE id = $1", [here]);
    }
    expect(await restores(app.path)).toEqual([]);
    expect(await volumes(app.id)).toEqual(all);
  });
});

/** The volumes a container mounts, by their names in Docker, and where. */
function mounts({ spec }: Extract<ActionRequest['action'], { case: 'createContainer' }>['value']) {
  return (spec?.mounts ?? []).map(({ source, containerPath }) => [source.value, containerPath]);
}

/** What a server answers to the actions whose answer the pipeline reads. */
function answer(
  kind: ActionRequest['action']['case'],
): MessageInitShape<typeof ActionResultSchema> {
  switch (kind) {
    case 'createContainer':
      return { result: { case: 'containerId', value: 'f'.repeat(64) } };
    case 'healthCheck':
      return { result: { case: 'healthCheck', value: { healthy: true } } };
    case 'restoreVolume':
      return {
        result: {
          case: 'transfer',
          value: { sizeBytes: BigInt(33 * MiB), sha256: 'b'.repeat(64), parts: 3 },
        },
      };
    default:
      return {};
  }
}
