import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Secret } from '@shipkeep/domain';
import {
  type ActionRequest,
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
          environmentId: fixture.environmentId,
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
  ) {
    const { token } = (await confirm(app.id, app.name).expect(201)).body as { token: string };
    return fixture.post(`${app.path}/volumes/restore`, 'owner', {
      volumes: Object.entries(given).map(([name, backupId]) => ({ name, backupId })),
      confirmation: token,
      ...more,
    });
  }
  const pass = (deploymentId: string) =>
    fixture.app.get(DeploymentPipeline).run(fixture.organizationId, deploymentId);
  /**
   * The servers do what they are asked, until nothing is left or `until` says to stop before an
   * action. `refuse` makes one fail with an error.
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
          const error = options.refuse?.[step];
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
    expect(next.name).toMatch(/^data-restored-[0-9a-f]{6}$/);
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
    expect(aside?.name).toMatch(/^data-\d{8}-2$/);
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
    const events = await auditLog().findMany({ where: { action: { contains: 'restore' } } });
    expect(events.map(({ action }) => action)).toEqual(
      expect.arrayContaining([
        'application.restore_requested',
        'volume.backup_restore_requested',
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

  it('changes nothing when it fails, before or after the data is there', async () => {
    const app = await application();
    const before = await volumes(app.id);
    const backupId = await backedUp(app, named(before, 'data'));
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
      const answer = await ask(app, given as Readonly<Record<string, string>>, more);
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
