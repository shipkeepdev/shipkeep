import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getContainerRuntimeClient } from 'testcontainers';

import { BACKUP_HTTPS, type BackupHttps } from '../modules/backups/backups.module';
import { BackupWorker } from '../modules/backups/infrastructure/backup-worker';
import { DatabaseWorker } from '../modules/data/infrastructure/database-worker';
import { environmentNetwork } from '../modules/deployments/domain/container-plan';
import { IssueJoinToken } from '../modules/fleet/application/issue-join-token';
import { AgentGateway } from '../modules/fleet/interface/agent-gateway';
import { ExternalOperationsWorker } from '../modules/operations/infrastructure/operation-recovery';
import { GUARDED_LIMITS, GuardedHttps } from '../platform/net/guarded-https';
import { addressPolicy } from '../platform/net/private-networks';

import { httpsFront } from './https-front';
import { type RealServer, realServer } from './real-server';
import { s3Storage } from './s3-storage';
import { tenantHttpFixture, type TenantHttpFixture } from './tenant-http';

export interface BackedUpServer {
  readonly fixture: TenantHttpFixture;
  readonly server: RealServer;
  /** What stands before the storage, where the requests of the server can be held. */
  readonly front: Awaited<ReturnType<typeof httpsFront>>;
  /** An archive as the bucket holds it, encrypted. */
  archive(objectKey: string): Promise<Buffer>;
  until(what: string, ready: () => Promise<boolean>): Promise<void>;
  /** Runs SQL in a database's own container, as its administrator. */
  psql(databaseId: string, ...statements: string[]): Promise<string>;
  close(): Promise<void>;
}

/**
 * The control plane with its workers, the agent built from this repository on this machine's
 * Docker, and an S3 storage over HTTPS that is the organization's backup target. Both sides reach
 * the storage at a private address that is opened to them.
 */
export async function backedUpServer(): Promise<BackedUpServer> {
  const closing: (() => Promise<unknown>)[] = [];
  // Every part, whatever another one answers: one left open would outlive the tests.
  const close = async () => {
    const failures: unknown[] = [];
    for (const end of closing.splice(0).reverse())
      await end().catch((error: unknown) => failures.push(error));
    if (failures.length) throw failures[0];
  };
  try {
    const gateway = `127.0.0.1:${String(await freePort())}`;
    for (const [name, value] of Object.entries({
      AGENT_GATEWAY_ADDR: gateway,
      AGENT_GATEWAY_SERVER_NAME: '127.0.0.1',
    })) {
      const previous = process.env[name];
      process.env[name] = value;
      closing.push(() => {
        if (previous === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = previous;
        return Promise.resolve();
      });
    }
    // This machine's address on Docker's own network: private, and not the loopback, which neither
    // side ever opens.
    const { container } = await getContainerRuntimeClient();
    const bridge = (await container.dockerode.getNetwork('bridge').inspect()) as {
      IPAM: { Config: { Gateway: string }[] };
    };
    const address = bridge.IPAM.Config[0].Gateway;
    const storage = await s3Storage(`shipkeep-restore-${randomBytes(4).toString('hex')}`);
    closing.push(() => storage.stop());
    const { env } = storage;
    const front = await httpsFront(env['SHIPKEEP_BACKUP_S3_ENDPOINT'] ?? '', address);
    closing.push(() => front.stop());
    const https: BackupHttps = (timeoutMs = GUARDED_LIMITS.timeoutMs) =>
      new GuardedHttps({
        allows: addressPolicy([`${address}/32`]),
        ca: front.ca,
        limits: { ...GUARDED_LIMITS, timeoutMs },
      });
    const fixture = await tenantHttpFixture([{ token: BACKUP_HTTPS, value: https }]);
    closing.push(() => fixture.close());
    await fixture.app.get(AgentGateway).start();
    for (const worker of [DatabaseWorker, BackupWorker, ExternalOperationsWorker])
      await fixture.app.get<{ start(): Promise<void> }>(worker).start();
    const token = await fixture.app.get(IssueJoinToken).execute({
      organizationId: fixture.organizationId,
      actor: { kind: 'user', id: fixture.actors.owner.id },
    });
    const server = await realServer({
      name: 'real-server',
      gateway,
      fingerprint: token.caFingerprint,
      joinToken: token.value.expose(),
      network: environmentNetwork(fixture.environmentId),
      storage: { address, ca: front.ca },
    });
    closing.push(() => server.close());
    const until = async (what: string, ready: () => Promise<boolean>): Promise<void> => {
      for (let attempt = 0; attempt < 360; attempt++) {
        if (await ready()) return;
        await delay(500);
      }
      throw new Error(`timed out waiting until ${what}; the agent said:\n${server.log()}`);
    };
    await until('the server is ready', async () => {
      const nodes = await fixture.get(`${fixture.root}/nodes`, 'owner').expect(200);
      return (nodes.body as { items: { status: string }[] }).items[0]?.status === 'ready';
    });
    await fixture
      .post(`${fixture.root}/backup-targets`, 'owner', {
        name: 'real-bucket',
        endpoint: front.url,
        region: 'us-east-1',
        bucket: env['SHIPKEEP_BACKUP_S3_BUCKET'],
        accessKeyId: env['SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID'],
        secretAccessKey: env['SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY'],
      })
      .expect(201);
    const psql = async (databaseId: string, ...statements: string[]): Promise<string> => {
      // The one that serves: a restore in place runs another beside it.
      const placed = await fixture.database.runTenant(fixture.organizationId, () =>
        fixture.database.client.allocation.findFirstOrThrow({
          where: { databaseId, state: 'placed' },
          select: { container: true },
        }),
      );
      const { output, exitCode } = await container.exec(container.getById(placed.container), [
        ...['psql', '-XAtq', '-U', 'postgres', '-d', 'app', '-v', 'ON_ERROR_STOP=1'],
        ...statements.flatMap((statement) => ['-c', statement]),
      ]);
      if (exitCode !== 0) throw new Error(`psql failed: ${output}`);
      return output.trim();
    };
    const direct = new S3Client({
      endpoint: env['SHIPKEEP_BACKUP_S3_ENDPOINT'],
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: {
        accessKeyId: env['SHIPKEEP_BACKUP_S3_ACCESS_KEY_ID'] ?? '',
        secretAccessKey: env['SHIPKEEP_BACKUP_S3_SECRET_ACCESS_KEY'] ?? '',
      },
    });
    closing.push(() => {
      direct.destroy();
      return Promise.resolve();
    });
    const archive = async (Key: string): Promise<Buffer> => {
      const Bucket = env['SHIPKEEP_BACKUP_S3_BUCKET'];
      const { Body } = await direct.send(new GetObjectCommand({ Bucket, Key }));
      return Buffer.from((await Body?.transformToByteArray()) ?? []);
    };
    return { fixture, server, front, archive, until, psql, close };
  } catch (error: unknown) {
    // Why it did not start is what matters, not what then failed to close.
    await close().catch(() => undefined);
    throw error;
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (!address || typeof address === 'string') throw new Error('no free port');
  return address.port;
}
