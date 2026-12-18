import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { INestApplication } from '@nestjs/common';
import * as x509 from '@peculiar/x509';
import { AgentGatewayService } from '@shipkeep/proto-ts';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { applyMigrations } from '../../testing/apply-migrations';
import { fleetDatabase, type FleetDatabase } from '../../testing/fleet-database';
import { POSTGRES_TEST_IMAGE } from '../../testing/postgres-image';
import { resetDatabase } from '../../testing/reset-database';

import { EnrollNode } from './application/enroll-node';
import { IssueJoinToken } from './application/issue-join-token';
import {
  generateEd25519KeyPair,
  importPrivateKey,
  importPublicKey,
  SIGNING_ALGORITHM,
} from './infrastructure/ca/x509';
import { X509CertificateAuthority } from './infrastructure/ca/x509-certificate-authority';
import { AgentGateway } from './interface/agent-gateway';

const actor = { kind: 'user' as const, id: '0192f0c0-0000-7000-8000-00000000c620' };
/** The organization numbered `n`, as a UUID. */
const organization = (n: number) => `0192f0c0-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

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

// ADR 0037 against PostgreSQL, with SHIPKEEP_WIREGUARD_RANGES=per-organization, as a shared
// control plane runs: ranges repeat across organizations, so the pool's 256 ranges bound no number
// of them, and each one suits the networks its first server reports.
describe('WireGuard ranges per organization against PostgreSQL', () => {
  let app: INestApplication | undefined;
  let container: StartedPostgreSqlContainer | undefined;
  let db: FleetDatabase;
  let caPem = '';
  let baseUrl = '';
  const variables = [
    'DATABASE_URL',
    'SHIPKEEP_KEK_FILE',
    'LOG_LEVEL',
    'SHIPKEEP_WIREGUARD_POOL',
    'SHIPKEEP_WIREGUARD_RANGES',
    'AGENT_GATEWAY_ADDR',
    'AGENT_GATEWAY_SERVER_NAME',
  ] as const;
  const previous = new Map(variables.map((name) => [name, process.env[name]]));

  beforeAll(async () => {
    const previousUrl = previous.get('DATABASE_URL');
    if (!previousUrl) container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE).start();
    const adminUrl = container?.getConnectionUri() ?? previousUrl ?? '';
    await resetDatabase(adminUrl);
    await applyMigrations(adminUrl, resolve(__dirname, '../../../prisma/migrations'));
    db = await fleetDatabase(adminUrl);
    process.env['DATABASE_URL'] = db.runtimeUrl;
    const kekPath = join(await mkdtemp(join(tmpdir(), 'shipkeep-ranges-')), 'kek');
    await writeFile(kekPath, randomBytes(32), { mode: 0o400 });
    process.env['SHIPKEEP_KEK_FILE'] = kekPath;
    process.env['LOG_LEVEL'] = 'error';
    process.env['SHIPKEEP_WIREGUARD_POOL'] = '10.210.0.0/16';
    process.env['SHIPKEEP_WIREGUARD_RANGES'] = 'per-organization';
    process.env['AGENT_GATEWAY_ADDR'] = '127.0.0.1:0';
    process.env['AGENT_GATEWAY_SERVER_NAME'] = 'localhost';
    const bootstrap = await import('../../bootstrap.js');
    const created = await bootstrap.createApp();
    await created.init();
    app = created;
    caPem = await created.get(X509CertificateAuthority).caCertificatePem();
    const gateway = created.get(AgentGateway);
    await gateway.start();
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('gateway has no TCP listener');
    baseUrl = `https://localhost:${String(address.port)}`;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await db.close();
    await container?.stop();
    for (const [name, value] of previous) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  });

  const rows = async (sql: string, values: readonly unknown[] = []) =>
    (await db.admin.query<Record<string, unknown>>(sql, [...values])).rows;

  /** Enrolls a server through the agent gateway, as an agent does, with the networks it reports. */
  const enrollOverGrpc = async (organizationId: string, privatePrefixes: string[]) => {
    if (!app) throw new Error('application did not start');
    const token = await app.get(IssueJoinToken).execute({ organizationId, actor });
    const client = createClient(
      AgentGatewayService,
      createGrpcTransport({
        baseUrl,
        nodeOptions: { ca: caPem, servername: 'localhost' },
        defaultTimeoutMs: 5000,
        idleConnectionTimeoutMs: 100,
      }),
    );
    return client.enroll({
      joinToken: token.value.expose(),
      csrPem: await agentCsr(),
      facts: { hostname: 'first', privatePrefixes },
      agentVersion: '0.1.0',
      wireguardPublicKey: randomBytes(32).toString('base64'),
    });
  };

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

  it('gives a first server that reports 10.210.0.0/24 the range 10.210.1.0/24', async () => {
    const lan = organization(0x620_001);
    await db.createOrganization(lan);
    const enrolled = await enrollOverGrpc(lan, ['10.210.0.0/24', '172.17.0.0/16']);
    expect(enrolled.wireguardIp).toBe('10.210.1.1');
  });

  // Every range of the pool overlaps its network: the lowest, and that server's agent then keeps
  // its mesh down with the reason (TestRealServerReportsItsNetworksAndTheMeshTheyOverlapStaysDown).
  it('gives a first server that reports 10.210.0.0/16 the range 10.210.0.0/24', async () => {
    const vpc = organization(0x620_002);
    await db.createOrganization(vpc);
    const enrolled = await enrollOverGrpc(vpc, ['10.210.0.0/16']);
    expect(enrolled.wireguardIp).toBe('10.210.0.1');
  });

  it('enrolls a server in each of 300 organizations, more than the pool has ranges', async () => {
    const organizations = Array.from({ length: 300 }, (_, i) => organization(i + 1));
    for (const id of organizations) await db.createOrganization(id);
    // In groups enrolled at once: organizations do not wait for each other's range.
    const addresses: string[] = [];
    for (let start = 0; start < organizations.length; start += 30) {
      const group = organizations.slice(start, start + 30);
      const results = await Promise.all(group.map((id) => enroll(id, 'server')));
      addresses.push(...results.map((result) => result.wireguardIp));
    }
    expect(addresses).toHaveLength(300);
    expect(new Set(addresses)).toEqual(new Set(['10.210.0.1']));
    expect(
      await rows(
        "SELECT host(network) || '/' || masklen(network) AS network, per_organization, count(*)::int AS ranges FROM wireguard_ranges WHERE organization_id = ANY($1::uuid[]) GROUP BY network, per_organization",
        [organizations],
      ),
    ).toEqual([{ network: '10.210.0.0/24', per_organization: true, ranges: 300 }]);
    // Each organization's range was audited once.
    expect(
      await rows(
        "SELECT count(*)::int AS assigned FROM audit_events WHERE action = 'fleet.wireguard_range.assigned' AND organization_id = ANY($1::uuid[])",
        [organizations],
      ),
    ).toEqual([{ assigned: 300 }]);
  });

  // Two first servers of one organization at once: one range, two addresses in it.
  it('gives one organization one range when two of its servers enroll at once', async () => {
    const pair = organization(0x620_003);
    await db.createOrganization(pair);
    const both = await Promise.all([enroll(pair, 'one'), enroll(pair, 'two')]);
    expect(both.map((result) => result.wireguardIp).sort()).toEqual(['10.210.0.1', '10.210.0.2']);
    expect(
      await rows(
        'SELECT count(*)::int AS ranges FROM wireguard_ranges WHERE organization_id = $1',
        [pair],
      ),
    ).toEqual([{ ranges: 1 }]);
  });
});
