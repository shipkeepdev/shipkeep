import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import * as x509 from '@peculiar/x509';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { applyMigrations } from '../../testing/apply-migrations';
import { fleetDatabase, type FleetDatabase } from '../../testing/fleet-database';
import { POSTGRES_TEST_IMAGE } from '../../testing/postgres-image';
import { resetDatabase } from '../../testing/reset-database';

import { EnrollNode } from './application/enroll-node';
import { IssueJoinToken } from './application/issue-join-token';
import { NODE_STORE, type NodeStore } from './application/ports';
import {
  generateEd25519KeyPair,
  importPrivateKey,
  importPublicKey,
  SIGNING_ALGORITHM,
} from './infrastructure/ca/x509';

const first = '0192f0c0-0000-7000-8000-00000000a033';
const second = '0192f0c0-0000-7000-8000-00000000b033';
const actor = { kind: 'user' as const, id: '0192f0c0-0000-7000-8000-00000000c033' };

async function agentCsr(): Promise<string> {
  const pair = await generateEd25519KeyPair();
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: 'CN=agent',
    keys: {
      publicKey: await importPublicKey(pair.publicKeyPem),
      privateKey: await importPrivateKey(pair.privateKeyPem),
    },
    signingAlgorithm: SIGNING_ALGORITHM,
  });
  return csr.toString('pem');
}

// ADR 0033 against PostgreSQL, through the API's restricted login: a /24 per organization from the
// pool, the lowest free host per node, never twice, whatever runs at once.
describe('WireGuard ranges and addresses against PostgreSQL', () => {
  let app: INestApplication | undefined;
  let container: StartedPostgreSqlContainer | undefined;
  let db: FleetDatabase;
  let adminUrl = '';
  const previousUrl = process.env['DATABASE_URL'];

  beforeAll(async () => {
    if (!previousUrl) container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE).start();
    adminUrl = container?.getConnectionUri() ?? previousUrl ?? '';
    await resetDatabase(adminUrl);
    await applyMigrations(adminUrl, resolve(__dirname, '../../../prisma/migrations'));
    db = await fleetDatabase(adminUrl);
    await db.createOrganization(first);
    await db.createOrganization(second);
    process.env['DATABASE_URL'] = db.runtimeUrl;
    const kekPath = join(await mkdtemp(join(tmpdir(), 'shipkeep-wireguard-')), 'kek');
    await writeFile(kekPath, randomBytes(32), { mode: 0o400 });
    process.env['SHIPKEEP_KEK_FILE'] = kekPath;
    process.env['LOG_LEVEL'] = 'error';
    const bootstrap = await import('../../bootstrap.js');
    const created = await bootstrap.createApp();
    await created.init();
    app = created;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db.close();
    await container?.stop();
    if (previousUrl === undefined) Reflect.deleteProperty(process.env, 'DATABASE_URL');
    else process.env['DATABASE_URL'] = previousUrl;
  });

  const enroll = async (organizationId: string, hostname: string) => {
    if (!app) throw new Error('application did not start');
    const token = await app.get(IssueJoinToken).execute({ organizationId, actor });
    return app.get(EnrollNode).execute({
      joinToken: token.value,
      csrPem: await agentCsr(),
      facts: { hostname },
      agentVersion: '0.1.0',
      wireguardPublicKey: randomBytes(32).toString('base64'),
    });
  };
  const rows = async (sql: string, values: readonly unknown[] = []) =>
    (await db.admin.query<Record<string, unknown>>(sql, [...values])).rows;

  it('gives each organization its own /24 and each node the lowest free host, at once too', async () => {
    const one = await enroll(first, 'one');
    const other = await enroll(second, 'other');
    expect([one.wireguardIp, other.wireguardIp]).toEqual(['10.210.0.1', '10.210.1.1']);
    // Five enrollments of one organization at once: five addresses, none twice.
    const many = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((name) => enroll(first, name)));
    expect(many.map((result) => result.wireguardIp).sort()).toEqual([
      '10.210.0.2',
      '10.210.0.3',
      '10.210.0.4',
      '10.210.0.5',
      '10.210.0.6',
    ]);
    expect(
      await rows(
        "SELECT host(network) || '/' || masklen(network) AS network, organization_id FROM wireguard_ranges ORDER BY network",
      ),
    ).toEqual([
      { network: '10.210.0.0/24', organization_id: first },
      { network: '10.210.1.0/24', organization_id: second },
    ]);
    const keys = await rows('SELECT wireguard_public_key FROM nodes WHERE id = $1', [one.nodeId]);
    expect(String(keys[0]?.['wireguard_public_key'])).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  // A server that still holds a peer set with the removed node would send it the next one's
  // traffic: its address waits for every server to drop it, which comes with the peer sets (#604).
  it('keeps the address of a removed node from the next one', async () => {
    if (!app) throw new Error('application did not start');
    const removed = await enroll(second, 'gone');
    expect(removed.wireguardIp).toBe('10.210.1.2');
    const nodes = app.get<NodeStore>(NODE_STORE);
    await app
      .get(PrismaUnitOfWork)
      .runTenant(second, () => nodes.remove(second, removed.nodeId, new Date()));
    expect((await enroll(second, 'next')).wireguardIp).toBe('10.210.1.3');
    const kept = await rows('SELECT host(wireguard_ip) AS ip, status FROM nodes WHERE id = $1', [
      removed.nodeId,
    ]);
    expect(kept).toEqual([{ ip: '10.210.1.2', status: 'removed' }]);
  });

  it('refuses an overlapping or malformed range and a node address that is not a host', async () => {
    const refused = async (sql: string, values: readonly unknown[]) => {
      await expect(db.admin.query(sql, [...values])).rejects.toThrow();
    };
    const third = '0192f0c0-0000-7000-8000-00000000d033';
    await db.createOrganization(third);
    await refused('INSERT INTO wireguard_ranges (network, organization_id) VALUES ($1, $2)', [
      '10.210.0.0/23', // overlaps two given ranges
      third,
    ]);
    for (const network of ['10.210.9.1/24', '10.210.9.0/25', 'fd00::/120'])
      await refused('INSERT INTO wireguard_ranges (network, organization_id) VALUES ($1, $2)', [
        network,
        third,
      ]);
    await refused("UPDATE nodes SET wireguard_ip = '10.210.0.0/24' WHERE organization_id = $1", [
      first,
    ]);
  });

  it('lets the API read and add ranges, never change or remove them', async () => {
    const runtime = new Client({ connectionString: db.runtimeUrl });
    await runtime.connect();
    try {
      await expect(runtime.query('SELECT count(*) FROM wireguard_ranges')).resolves.toBeDefined();
      await expect(
        runtime.query("UPDATE wireguard_ranges SET network = '10.210.200.0/24'"),
      ).rejects.toThrow(/permission denied/);
      await expect(runtime.query('DELETE FROM wireguard_ranges')).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await runtime.end();
    }
  });
});
