import { createHash, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import {
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { Decrypter } from 'age-encryption';
import { GenericContainer, getContainerRuntimeClient } from 'testcontainers';

import { GUARDED_LIMITS, GuardedHttps } from '../../platform/net/guarded-https';
import { addressPolicy } from '../../platform/net/private-networks';
import { httpsFront } from '../../testing/https-front';
import { DATABASE_OWNER, type RealServer, realServer } from '../../testing/real-server';
import { s3Storage } from '../../testing/s3-storage';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { DatabaseWorker } from '../data/infrastructure/database-worker';
import { environmentNetwork } from '../deployments/domain/container-plan';
import { IssueJoinToken } from '../fleet/application/issue-join-token';
import { AgentGateway } from '../fleet/interface/agent-gateway';
import { ExternalOperationsWorker } from '../operations/infrastructure/operation-recovery';

import { BackupSchedules } from './application/backup-schedules';
import { BACKUP_HTTPS, type BackupHttps } from './backups.module';
import { BackupWorker } from './infrastructure/backup-worker';

interface Shown {
  readonly id: string;
  readonly state: string;
  readonly attempt: number;
  readonly failure: { readonly reason: string } | null;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly endedAt: string | null;
  readonly destination: { readonly objectKey: string };
}

/**
 * "Back up now" for real (ADR 0038, M5.2d): the control plane and its workers, the agent built from
 * this repository, Docker, a PostgreSQL created through the API and an S3 storage over HTTPS, which
 * the control plane and the server each reach at a private address opened to them.
 */
describe('a backup of a managed database on a real server', () => {
  const previous: Record<string, string | undefined> = {};
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let server: RealServer;
  let storage: Awaited<ReturnType<typeof s3Storage>>;
  let front: Awaited<ReturnType<typeof httpsFront>>;
  let direct: S3Client;
  let bucket: string;
  let database: { id: string; image: string };
  let path: string;
  let recoveryKey: string;
  const ROWS = 2_000;

  beforeAll(async () => {
    const gateway = `127.0.0.1:${String(await freePort())}`;
    for (const [name, value] of Object.entries({
      AGENT_GATEWAY_ADDR: gateway,
      AGENT_GATEWAY_SERVER_NAME: '127.0.0.1',
    })) {
      previous[name] = process.env[name];
      process.env[name] = value;
    }
    // This machine's address on Docker's own network: private, and not the loopback, which neither
    // side ever opens.
    const { container } = await getContainerRuntimeClient();
    const bridge = (await container.dockerode.getNetwork('bridge').inspect()) as {
      IPAM: { Config: { Gateway: string }[] };
    };
    const address = bridge.IPAM.Config[0].Gateway;
    storage = await s3Storage(`shipkeep-server-${randomBytes(4).toString('hex')}`);
    const { env } = storage;
    front = await httpsFront(env['SHIPKEEP_BACKUP_S3_ENDPOINT'] ?? '', address);
    bucket = env['SHIPKEEP_BACKUP_S3_BUCKET'] ?? '';
    direct = new S3Client({
      region: 'us-east-1',
      endpoint: env['SHIPKEEP_BACKUP_S3_ENDPOINT'],
      forcePathStyle: true,
      credentials: {
        accessKeyId: env['SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID'] ?? '',
        secretAccessKey: env['SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY'] ?? '',
      },
    });
    const https: BackupHttps = (timeoutMs = GUARDED_LIMITS.timeoutMs) =>
      new GuardedHttps({
        allows: addressPolicy([`${address}/32`]),
        ca: front.ca,
        limits: { ...GUARDED_LIMITS, timeoutMs },
      });
    fixture = await tenantHttpFixture([{ token: BACKUP_HTTPS, value: https }]);
    await fixture.app.get(AgentGateway).start();
    await fixture.app.get(DatabaseWorker).start();
    await fixture.app.get(BackupWorker).start();
    await fixture.app.get(ExternalOperationsWorker).start();
    const token = await fixture.app.get(IssueJoinToken).execute({
      organizationId: fixture.organizationId,
      actor: { kind: 'user', id: fixture.actors.owner.id },
    });
    server = await realServer({
      name: 'real-server',
      gateway,
      fingerprint: token.caFingerprint,
      joinToken: token.value.expose(),
      network: environmentNetwork(fixture.environmentId),
      storage: { address, ca: front.ca },
    });
    await until('the server is ready', async () => {
      const nodes = await fixture.get(`${fixture.root}/nodes`, 'owner').expect(200);
      return (nodes.body as { items: { status: string }[] }).items[0]?.status === 'ready';
    });
    const created = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'orders-db',
        engine: 'postgresql',
        memoryBytes: 256 * 2 ** 20,
        diskBytes: 2 ** 30,
      })
      .expect(201);
    database = created.body as typeof database;
    server.adopt(database.id, DATABASE_OWNER);
    path = `${fixture.environment}/databases/${database.id}`;
    await until('the database runs', async () => {
      const { state, failure } = (await fixture.get(path).expect(200)).body as {
        state: string;
        failure: string | null;
      };
      if (failure) throw new Error(`${failure}; the agent said:\n${server.log()}`);
      return state === 'running';
    });
    // Enough that a dump of it, which does not compress, takes two parts.
    await psql(
      `CREATE TABLE notes AS SELECT n, gen_random_uuid()::text || repeat(md5(random()::text), 250)
         AS note FROM generate_series(1, ${String(ROWS)}) n;
       CREATE TABLE blobs AS SELECT n, gen_random_bytes(1024) AS bytes
         FROM generate_series(1, 24000) n`,
      'CREATE EXTENSION pgcrypto',
    );
  }, 400_000);
  afterAll(async () => {
    front.intercept(undefined);
    await (server as RealServer | undefined)?.close();
    await (fixture as typeof fixture | undefined)?.close();
    (direct as S3Client | undefined)?.destroy();
    await (front as typeof front | undefined)?.stop();
    await (storage as typeof storage | undefined)?.stop();
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
  }, 120_000);

  async function until(what: string, ready: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 360; attempt++) {
      if (await ready()) return;
      await delay(500);
    }
    throw new Error(`timed out waiting until ${what}; the agent said:\n${server.log()}`);
  }
  /** Runs SQL in the database's own container, as its administrator. */
  async function psql(...statements: string[]): Promise<string> {
    const [{ id }] = await server.containers(database.id, DATABASE_OWNER);
    return execute(id, [
      'psql',
      '-XAtq',
      '-U',
      'postgres',
      '-d',
      'app',
      ...statements.reverse().flatMap((statement) => ['-c', statement]),
    ]);
  }
  async function execute(container: string, command: string[]): Promise<string> {
    const { container: client } = await getContainerRuntimeClient();
    const { output, exitCode } = await client.exec(client.getById(container), command);
    if (exitCode !== 0) throw new Error(`${command[0] ?? ''} failed: ${output}`);
    return output.trim();
  }
  const ask = async () =>
    (await fixture.post(`${path}/backups`, 'owner', {}).expect(201)).body as Shown;
  const read = async ({ id }: Shown) =>
    (await fixture.get(`${path}/backups/${id}`).expect(200)).body as Shown;
  async function becomes(backup: Shown, state: string): Promise<Shown> {
    let now = backup;
    await until(`the backup is ${state}`, async () => {
      now = await read(backup);
      if (now.state === 'failed' && state !== 'failed')
        throw new Error(`${String(now.failure?.reason)}; the agent said:\n${server.log()}`);
      return now.state === state;
    });
    return now;
  }
  async function left(): Promise<{ archives: string[]; uploads: number }> {
    const objects = await direct.send(new ListObjectsV2Command({ Bucket: bucket }));
    const uploads = await direct.send(new ListMultipartUploadsCommand({ Bucket: bucket }));
    return {
      archives: (objects.Contents ?? []).map(({ Key }) => Key ?? ''),
      uploads: (uploads.Uploads ?? []).length,
    };
  }
  /** Holds the next part a server writes, until `drop`. */
  function hold(): { held: () => boolean; drop: () => void } {
    let waiting: ServerResponse | undefined;
    front.intercept((request, response) => {
      if (request.method !== 'PUT' || waiting) return false;
      waiting = response;
      return true;
    });
    return {
      held: () => waiting !== undefined,
      // The connection breaks: the agent, when it is still there, sends the part again.
      drop: () => waiting?.destroy(),
    };
  }

  it('goes to a target whose test made every call a backup makes', async () => {
    const { env } = storage;
    const created = await fixture
      .post(`${fixture.root}/backup-targets`, 'owner', {
        name: 'real-bucket',
        endpoint: front.url,
        region: 'us-east-1',
        bucket,
        prefix: 'shipkeep',
        accessKeyId: env['SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID'],
        secretAccessKey: env['SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY'],
      })
      .expect(201);
    ({ recoveryKey } = created.body as { recoveryKey: string });
    expect(recoveryKey).toMatch(/^AGE-SECRET-KEY-PQ-1/);
    expect(await left()).toEqual({ archives: [], uploads: 0 });
  });

  it('is an archive that the recovery key opens, and PostgreSQL restores by hand', async () => {
    const backup = await becomes(await ask(), 'succeeded');
    expect(await left()).toEqual({ archives: [backup.destination.objectKey], uploads: 0 });
    expect((await fixture.get(path).expect(200)).body).toMatchObject({
      backup: { lastSucceededAt: backup.endedAt, underway: false },
    });
    const { Body } = await direct.send(
      new GetObjectCommand({ Bucket: bucket, Key: backup.destination.objectKey }),
    );
    const archive = Buffer.from((await Body?.transformToByteArray()) ?? []);
    expect(archive.length).toBe(backup.sizeBytes);
    expect(archive.length).toBeGreaterThan(16 * 2 ** 20);
    expect(createHash('sha256').update(archive).digest('hex')).toBe(backup.sha256);
    // In clear, it would hold the table's name.
    expect(archive.includes('notes')).toBe(false);

    const decrypter = new Decrypter();
    decrypter.addIdentity(recoveryKey);
    const opened = Buffer.from(await decrypter.decrypt(archive));
    const end = opened.indexOf('\n');
    expect(opened.subarray(0, end).toString()).toMatch(
      new RegExp(`^shipkeep-backup 1 ${backup.id} postgresql-18 [0-9a-f]{64}$`),
    );
    const restored = await new GenericContainer(database.image.replace(/:[^@]+@/, '@'))
      .withEnvironment({ POSTGRES_PASSWORD: randomBytes(16).toString('hex'), POSTGRES_DB: 'app' })
      .withCopyContentToContainer([
        { content: opened.subarray(end + 1), target: '/tmp/orders-db.dump', mode: 0o644 },
      ])
      .start();
    try {
      const user = ['-U', 'postgres', '-h', '127.0.0.1'];
      await until('the other PostgreSQL answers', () =>
        execute(restored.getId(), ['pg_isready', ...user]).then(
          () => true,
          () => false,
        ),
      );
      await execute(restored.getId(), [
        'pg_restore',
        '-U',
        'postgres',
        '-d',
        'app',
        '--exit-on-error',
        '--no-owner',
        '/tmp/orders-db.dump',
      ]);
      const sums = `SELECT (SELECT count(*) || md5(string_agg(note, ',' ORDER BY n)) FROM notes)
        || (SELECT count(*) || md5(string_agg(encode(bytes, 'hex'), ',' ORDER BY n)) FROM blobs)`;
      const there = await execute(restored.getId(), [
        ...['psql', '-XAtq', '-U', 'postgres', '-d', 'app', '-c', sums],
      ]);
      expect(there).toMatch(new RegExp(`^${String(ROWS)}`));
      expect(there).toBe(await psql(sums));
    } finally {
      await restored.stop();
    }
  }, 240_000);

  it('holds its database meanwhile, and starts again when its agent was stopped', async () => {
    const before = await left();
    const first = hold();
    const backup = await ask();
    await until('the server writes a part', () => Promise.resolve(first.held()));
    expect((await left()).uploads).toBe(1);
    for (const operation of ['stop', 'restart']) {
      const refused = await fixture.post(`${path}/${operation}`, 'owner', {}).expect(409);
      expect(refused.body).toMatchObject({ code: 'copy_running' });
    }
    // A new password needs nobody to let go of the database: both go on.
    await fixture.post(`${path}/rotate-password`, 'owner', {}).expect(200);
    await until('the password is replaced', async () => {
      const { state, rotationFailure } = (await fixture.get(path).expect(200)).body as {
        state: string;
        rotationFailure: string | null;
      };
      if (rotationFailure) throw new Error(`${rotationFailure}; the agent said:\n${server.log()}`);
      return state === 'running';
    });
    expect(await read(backup)).toMatchObject({ state: 'copying', attempt: 1 });
    await server.restartAgent();
    first.drop();
    expect(await becomes(backup, 'waiting')).toMatchObject({
      attempt: 1,
      failure: { reason: 'copy_interrupted' },
    });
    await until('what it had sent is gone', async () => (await left()).uploads === 0);
    expect((await left()).archives).toEqual(before.archives);
    const ended = await becomes(backup, 'succeeded');
    expect(ended).toMatchObject({ attempt: 2, failure: null });
    expect(await left()).toEqual({
      archives: [...before.archives, ended.destination.objectKey].sort(),
      uploads: 0,
    });
  }, 300_000);

  it('keeps as many as its schedule says, and goes when someone deletes it', async () => {
    const byHand = (await left()).archives;
    await fixture
      .post(`${path}/backup-schedule`, 'owner', { cron: '0 3 * * *', keep: 1 })
      .expect(204);
    /** What a due time does, without waiting for three in the morning. */
    const due = async (hours: number): Promise<Shown> => {
      const { organizationId } = fixture;
      const at = new Date(Date.now() + hours * 3_600_000);
      const { id } = await fixture.database.runTenant(organizationId, () =>
        fixture.database.client.backupSchedule.findFirstOrThrow({ select: { id: true } }),
      );
      expect(await fixture.app.get(BackupSchedules).run(organizationId, id, 0, at)).toBe('done');
      const { items } = (await fixture.get(`${path}/backups`).expect(200)).body as {
        items: Shown[];
      };
      return becomes(items[0], 'succeeded');
    };
    const first = await due(0);
    const second = await due(1);
    await until('the first one is gone from the bucket', async () => {
      const { archives } = await left();
      return !archives.includes(first.destination.objectKey);
    });
    expect((await left()).archives).toEqual([...byHand, second.destination.objectKey].sort());
    expect((await fixture.get(path).expect(200)).body).toMatchObject({
      backup: { level: 'current', schedule: { keep: 1, retention: 'shipkeep', skipped: null } },
    });

    const confirmed = await fixture
      .post(`${fixture.root}/confirmations`, 'owner', {
        action: 'backup.delete',
        target: second.id,
        name: 'orders-db',
      })
      .expect(201);
    const { token: confirmation } = confirmed.body as { token: string };
    await fixture
      .post(`${fixture.environment}/backups/${second.id}/remove`, 'owner', { confirmation })
      .expect(204);
    await until('it is gone from the bucket', async () => {
      const { archives } = await left();
      return !archives.includes(second.destination.objectKey);
    });
    expect(await left()).toEqual({ archives: byHand, uploads: 0 });
  }, 240_000);

  it('leaves nothing once it is cancelled, and the database then stops', async () => {
    const before = await left();
    const first = hold();
    const backup = await ask();
    await until('the server writes a part', () => Promise.resolve(first.held()));
    await fixture.post(`${path}/backups/${backup.id}/cancel`, 'owner', {}).expect(200);
    first.drop();
    await becomes(backup, 'cancelled');
    await until('what it had sent is gone', async () => (await left()).uploads === 0);
    expect(await left()).toEqual(before);
    await fixture.post(`${path}/stop`, 'owner', {}).expect(200);
    await until('the database is stopped', async () => {
      const { state } = (await fixture.get(path).expect(200)).body as { state: string };
      return state === 'stopped';
    });
    const refused = await fixture.post(`${path}/backups`, 'owner', {}).expect(409);
    expect(refused.body).toMatchObject({ code: 'database_not_running' });
    // Not an address, a key nor a line of an archive in what the server logged.
    expect(server.log()).not.toMatch(/X-Amz|uploadId|AGE-SECRET|age1pq1|shipkeep-backup 1/);
  }, 240_000);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === 'string') throw new Error('no free port');
  return address.port;
}
