import { create } from '@bufbuild/protobuf';
import { type ActionRequest, ActionUpdateSchema, OperationState } from '@shipkeep/proto-ts';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import { runningDatabase, storedTarget } from '../../testing/backed-up-database';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { MemoryBackupStorage } from '../../testing/memory-backup-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';
import type { TenantActor } from '../../testing/tenant-personas';
import { DeploymentPipeline } from '../deployments/application/deployment-pipeline';
import { AgentActions } from '../fleet/application/agent-actions';
import { AGENT_ACTION_STORE, type AgentActionStore } from '../fleet/application/ports';
import { TransferSigning } from '../fleet/application/transfer-signing';

import { BackupRuns } from './application/backup-runs';
import { BackupSchedules } from './application/backup-schedules';
import { BACKUP_STORAGE } from './application/ports';
import { RestoreTests } from './application/restore-tests';

const MiB = 2 ** 20;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SENT = [16 * MiB, 5];

type VolumeCopy = Extract<ActionRequest['action'], { case: 'backupVolume' }>['value'];
interface Backup {
  readonly id: string;
  readonly subject: string;
  readonly volumeId: string | null;
  readonly volumeName: string | null;
  readonly applicationId: string | null;
  readonly applicationName: string | null;
  readonly state: string;
  readonly failure: { readonly reason: string } | null;
  readonly scheduled: boolean;
  readonly destination: { readonly objectKey: string };
}
interface Volume {
  readonly id: string;
  readonly name: string;
  readonly backup: {
    readonly level: string;
    readonly underway: boolean;
    readonly lastSucceededAt: string | null;
    readonly schedule: { readonly cron: string; readonly keep: number } | null;
  } | null;
}
type Plan = { readonly schedule: string; readonly keep?: number; readonly pause?: boolean };

/**
 * Backups of an application's volumes (ADR 0038, section 6, M5.3d), with the real pipeline, the
 * schedules, PostgreSQL and the restricted runtime role. The servers and the storage are played here.
 */
describe('the backups of volumes with PostgreSQL', () => {
  const storage = new MemoryBackupStorage();
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  let targetId: string;
  let now: number;
  let count = 0;

  beforeAll(async () => {
    fixture = await tenantHttpFixture([{ token: BACKUP_STORAGE, value: storage }]);
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await enrollTestNode(fixture, {
      name: 'edge-a',
      facts: {
        architecture: 'amd64',
        cpu_count: 64,
        memory_bytes: 2 ** 38,
        hostname: 'edge-a',
        agent_version: 'dev',
      },
    });
    // It never goes away, whatever the time of a test.
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() + interval '30 days'");
    targetId = await storedTarget(fixture);
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    now = Date.now();
    storage.around = () => undefined;
    await fixture.prisma.identityThrottle.deleteMany();
    await admin.query("UPDATE agent_actions SET state = 'failed' WHERE completed_at IS NULL");
  });

  const clock = () => new Date(now);
  const tenant = <T>(work: () => Promise<T>) =>
    fixture.database.runTenant(fixture.organizationId, work);
  const config = (name: string, backup?: Plan, volume = 'data') => ({
    version: 1,
    name,
    build: { type: 'image', image: `ghcr.io/acme/files@sha256:${'c'.repeat(64)}` },
    run: { port: 3000 },
    domains: [`${name}.example.com`],
    volumes: [{ name: volume, path: '/data', size: '1Gi', ...(backup ? { backup } : {}) }],
  });
  const applications = () => `${fixture.environment}/applications`;
  async function application(backup?: Plan): Promise<{ id: string; name: string; path: string }> {
    const name = `files-${String(++count)}`;
    const { body } = await fixture
      .post(applications(), 'owner', { config: config(name, backup) })
      .expect(201);
    const { id } = body as { id: string };
    return { id, name, path: `${applications()}/${id}` };
  }
  const save = async (path: string, next: object) => {
    const { configSha } = (await fixture.get(path).expect(200)).body as { configSha: string };
    return fixture.post(`${path}/config`, 'owner', { expectedConfigSha: configSha, config: next });
  };
  const queue = async (path: string) =>
    (
      (await fixture.post(`${path}/deployments`, 'owner', {}).expect(201)).body as {
        deployment: { id: string };
      }
    ).deployment.id;
  const pass = (deploymentId: string) =>
    fixture.app.get(DeploymentPipeline).run(fixture.organizationId, deploymentId);
  const succeed = (deploymentId: string) =>
    admin.query(
      `UPDATE agent_actions SET state = 'succeeded', completed_at = now(), updated_at = now(),
         result = jsonb_build_object('containerId', md5(idempotency_key))
       WHERE deployment_id = $1 AND state = 'queued'`,
      [deploymentId],
    );
  async function finish(deploymentId: string, path: string): Promise<void> {
    for (let round = 0; round < 20; round++) {
      if ((await pass(deploymentId)) === 'done') break;
      await succeed(deploymentId);
    }
    const { body } = await fixture.get(`${path}/deployments/${deploymentId}`).expect(200);
    expect(body).toMatchObject({ state: 'succeeded', error: null });
  }
  /** Deploys, with the server succeeding at everything. */
  async function deploy(path: string, next?: object): Promise<void> {
    if (next) expect((await save(path, next)).status).toBe(200);
    await finish(await queue(path), path);
  }
  const volumes = async () =>
    ((await fixture.get(`${fixture.environment}/volumes`).expect(200)).body as { items: Volume[] })
      .items;
  async function volumeOf(applicationId: string, name = 'data'): Promise<Volume> {
    const { rows } = await admin.query<{ id: string }>(
      'SELECT id FROM volumes WHERE application_id = $1 AND name = $2',
      [applicationId, name],
    );
    const found = (await volumes()).find(({ id }) => id === rows[0].id);
    if (!found) throw new Error('no such volume');
    return found;
  }
  const backupsOf = (volumeId: string) => `${fixture.environment}/volumes/${volumeId}/backups`;
  const read = async (volumeId: string, id: string) =>
    (await fixture.get(`${backupsOf(volumeId)}/${id}`).expect(200)).body as Backup;
  const list = async (path: string) =>
    ((await fixture.get(path).expect(200)).body as { items: Backup[] }).items;
  const run = (id: string) => fixture.app.get(BackupRuns).run(fixture.organizationId, id, clock);
  const schedule = async (volumeId: string) =>
    (
      await admin.query<{ id: string; cron: string; keep: number; pause: boolean }>(
        'SELECT id, cron, keep, pause FROM backup_schedules WHERE volume_id = $1',
        [volumeId],
      )
    ).rows.at(0);
  const due = async (volumeId: string, waited = 0) =>
    fixture.app
      .get(BackupSchedules)
      .run(fixture.organizationId, (await schedule(volumeId))?.id ?? '', waited, clock());
  const identity = () => ({ organizationId: fixture.organizationId, nodeId, serial: '' });

  /** Plays the server for the copies it is asked: each succeeds, or fails with `error`. */
  async function serve(error?: string): Promise<VolumeCopy[]> {
    const actions = fixture.app.get(AgentActions);
    const copies: VolumeCopy[] = [];
    for (const request of await actions.deliverable(identity(), new Set(), clock())) {
      if (request.action.case !== 'backupVolume') continue;
      copies.push(request.action.value);
      const signed = await fixture.app
        .get(TransferSigning)
        .sign(identity(), { actionId: request.actionId, firstPart: 1, count: 2 }, clock());
      const url = signed && new URL(signed.parts[0].url.expose());
      if (url) storage.write(url.searchParams.get('uploadId') ?? '', ...SENT);
      await actions.record(
        identity(),
        create(ActionUpdateSchema, {
          actionId: request.actionId,
          ...(error
            ? { state: OperationState.COMPENSATED, error }
            : {
                state: OperationState.SUCCEEDED,
                result: {
                  result: {
                    case: 'transfer',
                    value: {
                      sizeBytes: BigInt(SENT.reduce((total, size) => total + size)),
                      sha256: 'b'.repeat(64),
                      parts: SENT.length,
                    },
                  },
                },
              }),
        }),
        clock(),
      );
    }
    return copies;
  }
  /** Makes the backup that a volume has under way to its end. */
  async function complete(volumeId: string): Promise<Backup> {
    const [{ id }] = await list(backupsOf(volumeId));
    await run(id);
    expect(await serve()).toHaveLength(1);
    expect(await run(id)).toBeUndefined();
    return read(volumeId, id);
  }
  const audited = async (volumeId: string) =>
    (
      await auditLog().findMany({
        where: { targetType: 'volume', targetId: volumeId, action: { contains: 'backup' } },
        orderBy: { id: 'asc' },
      })
    ).map(({ action, metadata }) => ({ action, ...(metadata as object) }));

  it('refuses a configuration whose backups would never be made', async () => {
    const bad = (backup: Plan) =>
      fixture.post(applications(), 'owner', { config: config('never', backup) });
    for (const [plan, field] of [
      ['*/5 * * * *', '/volumes/0/backup/schedule'],
      ['0 0 31 2 *', '/volumes/0/backup/schedule'],
      ['99 3 * * *', '/volumes/0/backup/schedule'],
    ])
      expect((await bad({ schedule: plan }).expect(400)).body).toMatchObject({
        code: 'invalid_backup_schedule',
        details: { field },
      });
    // Without a target, on save, then at the next deployment when the target has gone since.
    const { path } = await application({ schedule: '0 3 * * *' });
    await admin.query('UPDATE backup_targets SET is_default = false');
    try {
      const refused = { code: 'backup_target_missing', details: { field: '/volumes/0/backup' } };
      expect((await bad({ schedule: '0 3 * * *' }).expect(409)).body).toMatchObject(refused);
      const deployment = await fixture.post(`${path}/deployments`, 'owner', {}).expect(409);
      expect(deployment.body).toMatchObject(refused);
    } finally {
      await admin.query('UPDATE backup_targets SET is_default = true');
    }
  });

  it('backs a volume up when its configuration says, and keeps as many as it says', async () => {
    const { id, name, path } = await application({ schedule: '0 3 * * *', keep: 2, pause: true });
    await deploy(path);
    const { id: volumeId, backup } = await volumeOf(id);
    expect(backup).toMatchObject({
      level: 'never',
      underway: false,
      schedule: { cron: '0 3 * * *', keep: 2 },
    });
    expect(await schedule(volumeId)).toMatchObject({ cron: '0 3 * * *', keep: 2, pause: true });

    expect(await due(volumeId)).toBe('done');
    const [{ id: first }] = await list(backupsOf(volumeId));
    expect(await run(first)).toBe(15);
    expect((await volumeOf(id)).backup).toMatchObject({ underway: true });
    const [copy] = await serve();
    expect(copy).toMatchObject({ volume: `sk-vol-${id.slice(-12)}-data`, pause: true });
    expect(copy.s3Target?.firstLine).toMatch(
      new RegExp(`^shipkeep-backup 1 ${first} volume [0-9a-f]{64}$`),
    );
    expect(copy.s3Target?.identity).toBe('');
    expect(await run(first)).toBeUndefined();
    const done = await read(volumeId, first);
    expect(done).toMatchObject({
      subject: 'volume',
      state: 'succeeded',
      scheduled: true,
      volumeId,
      volumeName: 'data',
      applicationId: id,
      applicationName: name,
      databaseId: null,
      databaseName: null,
      engine: null,
      pause: true,
      diskBytes: 2 ** 30,
    });
    expect(done.destination.objectKey).toMatch(
      new RegExp(`^shipkeep/volumes/${name}-data-${volumeId}/[0-9TZ]+-${first}-1\\.tar\\.age$`),
    );
    expect((await volumeOf(id)).backup).toMatchObject({ level: 'current', underway: false });

    // Two more: the first one goes, its archive with it.
    for (let day = 1; day < 3; day++) {
      now += 24 * HOUR;
      expect(await due(volumeId)).toBe('done');
      await complete(volumeId);
    }
    expect((await list(backupsOf(volumeId))).map((each) => each.id)).not.toContain(first);
    expect(await list(backupsOf(volumeId))).toHaveLength(2);
    await run(first);
    expect(storage.archives.has(done.destination.objectKey)).toBe(false);
    const events = await audited(volumeId);
    expect(events.map(({ action }) => action)).toEqual([
      'volume.backup_schedule_set',
      ...['requested', 'succeeded', 'requested', 'succeeded', 'requested'].map(
        (what) => `volume.backup_${what}`,
      ),
      'volume.backup_succeeded',
      'volume.backup_deleted',
    ]);
    expect(events.at(-1)).toMatchObject({ backupId: first, reason: 'retention', name: 'data' });
    // Nothing of the archive's secret stays in the queue, nor reaches an event.
    const secret = copy.s3Target?.firstLine.split(' ').at(-1) ?? '';
    const action = await tenant(() =>
      fixture.app
        .get<AgentActionStore>(AGENT_ACTION_STORE)
        .findByKey(fixture.organizationId, nodeId, `bk:${first}:1`),
    );
    expect(secret).toHaveLength(64);
    expect(Buffer.from(action?.payload ?? []).toString('latin1')).not.toContain(secret);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it('never removes a good backup because someone deployed', async () => {
    const { id, name, path } = await application({ schedule: '0 3 * * *', keep: 5 });
    await deploy(path);
    const { id: volumeId } = await volumeOf(id);
    for (let day = 0; day < 3; day++) {
      now += 24 * HOUR;
      await due(volumeId);
      await complete(volumeId);
    }
    const before = await schedule(volumeId);
    // More of them, or another pause: the same schedule, which counts what it made.
    await deploy(path, config(name, { schedule: '0 3 * * *', keep: 6, pause: true }));
    expect(await schedule(volumeId)).toEqual({ ...before, keep: 6, pause: true });
    // Fewer, or at other times: another one, which counts its own.
    await deploy(path, config(name, { schedule: '0 3 * * *', keep: 1 }));
    expect((await schedule(volumeId))?.id).not.toBe(before?.id);
    now += 24 * HOUR;
    await due(volumeId);
    await complete(volumeId);
    expect(await list(backupsOf(volumeId))).toHaveLength(4);
    now += 24 * HOUR;
    await due(volumeId);
    await complete(volumeId);
    // Its own previous one went, and no other.
    expect(await list(backupsOf(volumeId))).toHaveLength(4);

    // Left out of the file, then with its volume: no schedule, and the backups stay.
    await deploy(path, config(name));
    expect(await schedule(volumeId)).toBeUndefined();
    expect((await volumeOf(id)).backup).toMatchObject({ level: 'unscheduled', schedule: null });
    await deploy(path, config(name, { schedule: '0 5 * * *' }));
    expect(await schedule(volumeId)).toMatchObject({ cron: '0 5 * * *', keep: 14, pause: false });
    await deploy(path, config(name, undefined, 'other'));
    expect(await schedule(volumeId)).toBeUndefined();
    expect(await list(backupsOf(volumeId))).toHaveLength(4);
    const { rows } = await admin.query<{ count: string }>(
      "SELECT count(*) FROM shipkeep_jobs.schedule WHERE name = 'backup-schedule' AND data->>'scheduleId' = $1",
      [before?.id],
    );
    expect(rows).toEqual([{ count: '0' }]);
  });

  it('keeps a paused backup and a deployment apart', async () => {
    const { id, path } = await application({ schedule: '0 3 * * *', pause: true });
    await deploy(path);
    const { id: volumeId } = await volumeOf(id);
    const ask = (body: object = {}) => fixture.post(backupsOf(volumeId), 'owner', body);

    // The backup first: the deployment prepares, and stops nothing until the volume was read.
    const { id: first } = (await ask().expect(201)).body as Backup;
    await run(first);
    const deploymentId = await queue(path);
    const asked = async () =>
      (
        await admin.query<{ key: string }>(
          "SELECT split_part(idempotency_key, ':', 3) AS key FROM agent_actions WHERE deployment_id = $1",
          [deploymentId],
        )
      ).rows.map(({ key }) => key);
    for (let round = 0; round < 6; round++) {
      expect(await pass(deploymentId)).toBe('wait');
      await succeed(deploymentId);
    }
    expect(await asked()).toContain('volume');
    expect(await asked()).not.toContain('page');
    expect(await asked()).not.toContain('stop');
    await serve();
    await pass(deploymentId);
    expect(await asked()).toContain('page');

    // The deployment first: a person is told, a schedule waits, one without a pause goes on.
    await run(first);
    expect((await ask().expect(409)).body).toMatchObject({ code: 'application_deploying' });
    expect(await due(volumeId)).toBe('again');
    const { id: second } = (await ask({ pause: false }).expect(201)).body as Backup;
    await fixture.post(`${backupsOf(volumeId)}/${second}/cancel`, 'owner', {}).expect(200);
    await run(second);
    await finish(deploymentId, path);
    expect(await due(volumeId, 1)).toBe('done');

    // A deployment that starts between the request and the copy: another attempt, later.
    const [{ id: third }] = await list(backupsOf(volumeId));
    const other = await queue(path);
    expect(await run(third)).toBe(60);
    expect(await read(volumeId, third)).toMatchObject({
      state: 'waiting',
      failure: { reason: 'application_deploying' },
    });
    now += 2 * MINUTE;
    expect(await run(third)).toBe(15);
    expect(await read(volumeId, third)).toMatchObject({ state: 'waiting' });
    await finish(other, path);
    expect(await run(third)).toBe(15);
    expect(await serve()).toMatchObject([{ pause: true }]);
  });

  it('tests none of them: no engine could say that the files came back', async () => {
    const { id, path } = await application({ schedule: '0 3 * * *' });
    await deploy(path);
    const { id: volumeId, backup } = await volumeOf(id);
    expect(backup).not.toHaveProperty('restoreTests');
    expect(await due(volumeId)).toBe('done');
    const made = await complete(volumeId);
    expect(made).toMatchObject({ state: 'succeeded', scheduled: true, restoreTest: null });
    const tests = fixture.app.get(RestoreTests);
    expect(await tests.run(fixture.organizationId, made.id, clock)).toBeUndefined();
    expect((await admin.query('SELECT 1 FROM restore_tests')).rows).toEqual([]);
    // Whatever asks for it, the tables refuse it too.
    await expect(
      admin.query('UPDATE backup_schedules SET restore_tests_since = now() WHERE volume_id = $1', [
        volumeId,
      ]),
    ).rejects.toMatchObject({ constraint: 'backup_schedules_restore_tests_check' });
    await expect(
      admin.query('UPDATE backups SET tables = 1 WHERE id = $1', [made.id]),
    ).rejects.toMatchObject({ constraint: 'backups_tables_subject_check' });
  });

  it('lists them while a deployment holds the volume', async () => {
    const { id, path } = await application();
    await deploy(path);
    const { id: volumeId } = await volumeOf(id);
    await fixture.post(backupsOf(volumeId), 'owner', {}).expect(201);
    await admin.query('BEGIN');
    try {
      await admin.query('SELECT id FROM volumes WHERE id = $1 FOR UPDATE', [volumeId]);
      const read = fixture.get(backupsOf(volumeId)).timeout(5_000).expect(200);
      expect(((await read).body as { items: Backup[] }).items).toHaveLength(1);
    } finally {
      await admin.query('ROLLBACK');
    }
    // By its own environment alone.
    const { body: other } = await fixture
      .post(`${fixture.project}/environments`, 'owner', { name: 'elsewhere' })
      .expect(201);
    const elsewhere = `${fixture.project}/environments/${(other as { id: string }).id}`;
    await fixture.get(`${elsewhere}/volumes/${volumeId}/backups`).expect(404);
  });

  it('says why a backup failed, and tries again what may go better', async () => {
    const { id, path } = await application();
    await deploy(path);
    const { id: volumeId, backup } = await volumeOf(id);
    expect(backup).toMatchObject({ level: 'never', schedule: null });
    for (const [error, reason, state] of [
      ['the volume changed while it was backed up', 'volume_changed', 'waiting'],
      ['the volume is not on the server any more', 'volume_missing', 'failed'],
      [
        'the volume holds something no backup keeps, such as a device',
        'volume_unsupported',
        'failed',
      ],
      ['the backup took longer than a container may stay paused', 'pause_too_long', 'failed'],
      ['action not supported by this agent', 'agent_outdated', 'failed'],
    ]) {
      const { body } = await fixture.post(backupsOf(volumeId), 'owner', {}).expect(201);
      const asked = body as Backup;
      expect(asked).toMatchObject({ pause: false, scheduled: false });
      await run(asked.id);
      await serve(error);
      await run(asked.id);
      expect(await read(volumeId, asked.id)).toMatchObject({ state, failure: { reason } });
      await fixture.post(`${backupsOf(volumeId)}/${asked.id}/cancel`, 'owner', {});
      await run(asked.id);
    }
    // Two at a time, never.
    await fixture.post(backupsOf(volumeId), 'owner', {}).expect(201);
    const twice = await fixture.post(backupsOf(volumeId), 'owner', {}).expect(409);
    expect(twice.body).toMatchObject({ code: 'backup_running' });
  });

  it('asks for the right to deploy, then for the right to delete the volume', async () => {
    const { id, path } = await application();
    await deploy(path);
    const { id: volumeId } = await volumeOf(id);
    const backups = backupsOf(volumeId);
    await fixture.post(backups, 'environmentViewer', {}).expect(404);
    await fixture.post(backups, 'outsider', {}).expect(404);
    await fixture.get(backups, 'outsider').expect(404);
    await fixture.post(backupsOf(uuidv7()), 'owner', {}).expect(404);
    await fixture.get(backupsOf(uuidv7())).expect(404);
    await fixture.post(backups, 'owner', { pause: 'yes' }).expect(400);

    await fixture.post(backups, 'owner', {}).expect(201);
    const kept = await complete(volumeId);
    const confirm = (action: string, name: string, actor: TenantActor = 'owner') =>
      fixture.post(`${fixture.root}/confirmations`, actor, { action, target: kept.id, name });
    const removal = `${fixture.environment}/volume-backups/${kept.id}/remove`;
    // The permission and the route of a database's backup open nothing of a volume's.
    await confirm('backup.delete', 'data').expect(404);
    const { body: mistyped } = await confirm('volume_backup.delete', 'files').expect(400);
    expect(mistyped).toMatchObject({ code: 'confirmation_name_mismatch' });
    await confirm('volume_backup.delete', 'data', 'environmentDeveloper').expect(404);
    const { token } = (await confirm('volume_backup.delete', 'data').expect(201)).body as {
      token: string;
    };
    const body = { confirmation: token };
    await fixture
      .post(`${fixture.environment}/backups/${kept.id}/remove`, 'owner', body)
      .expect(404);
    await fixture.post(removal, 'environmentDeveloper', body).expect(404);
    await fixture.post(removal, 'owner', { confirmation: `${token}x` }).expect(400);
    await fixture.post(removal, 'owner', body).expect(204);
    await fixture.get(`${backups}/${kept.id}`).expect(404);
    expect((await audited(volumeId)).at(-1)).toMatchObject({
      action: 'volume.backup_deleted',
      reason: 'requested',
      archive: 'removing',
    });
  });

  it('outlives its volume, whose data nobody deletes while it is read', async () => {
    const { id, name, path } = await application({ schedule: '0 3 * * *' });
    await deploy(path);
    const { id: volumeId } = await volumeOf(id);
    // Detached, it can still be backed up: that is when it matters.
    await deploy(path, config(name, undefined, 'other'));
    await fixture.post(backupsOf(volumeId), 'owner', {}).expect(201);
    const [{ id: backupId }] = await list(backupsOf(volumeId));
    await run(backupId);
    const token = async () =>
      (
        (
          await fixture
            .post(`${fixture.root}/confirmations`, 'owner', {
              action: 'volume.remove',
              target: volumeId,
              name: 'data',
            })
            .expect(201)
        ).body as { token: string }
      ).token;
    const remove = async () =>
      fixture.post(`${fixture.environment}/volumes/${volumeId}/remove`, 'owner', {
        confirmation: await token(),
      });
    const refused = await remove();
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'volume_being_copied' });
    await serve();
    await run(backupId);
    expect((await remove()).status).toBe(202);
    const { body } = await fixture.post(backupsOf(volumeId), 'owner', {}).expect(409);
    expect(body).toMatchObject({ code: 'volume_not_ready' });
    for (const request of await fixture.app
      .get(AgentActions)
      .deliverable(identity(), new Set(), clock()))
      if (request.action.case === 'removeVolume')
        await fixture.app.get(AgentActions).record(
          identity(),
          create(ActionUpdateSchema, {
            actionId: request.actionId,
            state: OperationState.SUCCEEDED,
          }),
          clock(),
        );
    await fixture.get(backupsOf(volumeId)).expect(404);
    const left = (await list(`${fixture.environment}/backups`)).find(
      (backup) => backup.id === backupId,
    );
    expect(left).toMatchObject({ state: 'succeeded', volumeId: null, volumeName: 'data' });
  });

  it('leaves the files of a database to its dumps, and a removed server alone', async () => {
    const databaseId = await runningDatabase(fixture, admin, 'orders-db');
    const { rows } = await admin.query<{ id: string }>(
      'SELECT id FROM volumes WHERE database_id = $1',
      [databaseId],
    );
    const ofDatabase = await fixture.post(backupsOf(rows[0].id), 'owner', {}).expect(409);
    expect(ofDatabase.body).toMatchObject({ code: 'volume_of_database' });
    expect((await volumes()).find(({ id }) => id === rows[0].id)?.backup).toBeNull();

    const { id, path } = await application({ schedule: '0 3 * * *' });
    await deploy(path);
    const { id: volumeId } = await volumeOf(id);
    await admin.query("UPDATE nodes SET status = 'removed' WHERE id = $1", [nodeId]);
    try {
      const gone = await fixture.post(backupsOf(volumeId), 'owner', {}).expect(409);
      expect(gone.body).toMatchObject({ code: 'volume_server_removed' });
      expect(await due(volumeId)).toBe('done');
      expect((await audited(volumeId)).at(-1)).toMatchObject({
        action: 'volume.backup_skipped',
        reason: 'volume_server_removed',
      });
    } finally {
      await admin.query("UPDATE nodes SET status = 'ready' WHERE id = $1", [nodeId]);
    }
    // Its target stays while a backup goes to it.
    await fixture.post(backupsOf(volumeId), 'owner', {}).expect(201);
    expect(
      (
        await admin.query('SELECT 1 FROM backups WHERE volume_id = $1 AND target_id = $2', [
          volumeId,
          targetId,
        ])
      ).rowCount,
    ).toBe(1);
  });
});
