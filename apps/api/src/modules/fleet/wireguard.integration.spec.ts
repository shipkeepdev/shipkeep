import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import * as x509 from '@peculiar/x509';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { create, fromBinary } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { ActionRequestSchema, WireGuardPeerSeenSchema } from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { applyMigrations } from '../../testing/apply-migrations';
import { fleetDatabase, type FleetDatabase } from '../../testing/fleet-database';
import { POSTGRES_TEST_IMAGE } from '../../testing/postgres-image';
import { resetDatabase } from '../../testing/reset-database';

import { EnrollNode } from './application/enroll-node';
import { IssueJoinToken } from './application/issue-join-token';
import { MeshPeers } from './application/mesh-peers';
import { PrivateNetworkReports } from './application/private-network-reports';
import {
  AGENT_ACTION_STORE,
  type AgentActionStore,
  MESH_STORE,
  type MeshStore,
  NODE_STORE,
  type NodeStore,
} from './application/ports';
import { WireGuardMembership } from './application/wireguard-membership';
import { containerBlockOf } from './domain/wireguard';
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
  // The assertions name addresses of the default pools, whatever the environment sets.
  const previousPool = process.env['SHIPKEEP_WIREGUARD_POOL'];
  const previousContainerPool = process.env['SHIPKEEP_CONTAINER_POOL'];
  // And unique ranges (ADR 0033), whatever the environment sets: per-organization ones have their
  // own suite.
  const previousRanges = process.env['SHIPKEEP_WIREGUARD_RANGES'];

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
    process.env['SHIPKEEP_WIREGUARD_POOL'] = '10.210.0.0/16';
    process.env['SHIPKEEP_CONTAINER_POOL'] = '10.216.0.0/13';
    process.env['SHIPKEEP_WIREGUARD_RANGES'] = 'unique';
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
    if (previousPool === undefined) Reflect.deleteProperty(process.env, 'SHIPKEEP_WIREGUARD_POOL');
    else process.env['SHIPKEEP_WIREGUARD_POOL'] = previousPool;
    if (previousContainerPool === undefined)
      Reflect.deleteProperty(process.env, 'SHIPKEEP_CONTAINER_POOL');
    else process.env['SHIPKEEP_CONTAINER_POOL'] = previousContainerPool;
    if (previousRanges === undefined)
      Reflect.deleteProperty(process.env, 'SHIPKEEP_WIREGUARD_RANGES');
    else process.env['SHIPKEEP_WIREGUARD_RANGES'] = previousRanges;
  });

  const enroll = async (
    organizationId: string,
    hostname: string,
    privatePrefixes: readonly string[] = [],
  ) => {
    if (!app) throw new Error('application did not start');
    const token = await app.get(IssueJoinToken).execute({ organizationId, actor });
    return app.get(EnrollNode).execute({
      joinToken: token.value,
      csrPem: await agentCsr(),
      facts: { hostname },
      agentVersion: '0.1.0',
      wireguardPublicKey: randomBytes(32).toString('base64'),
      privatePrefixes,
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
    // An organization of its own, so the addresses do not depend on the other tests.
    const org = '0192f0c0-0000-7000-8000-00000000a133';
    await db.createOrganization(org);
    const base = await enroll(org, 'stays');
    const range = base.wireguardIp.replace(/\.1$/, '');
    expect(`${range}.1`).toBe(base.wireguardIp);
    const removed = await enroll(org, 'gone');
    expect(removed.wireguardIp).toBe(`${range}.2`);
    const nodes = app.get<NodeStore>(NODE_STORE);
    await app
      .get(PrismaUnitOfWork)
      .runTenant(org, () => nodes.remove(org, removed.nodeId, new Date()));
    expect((await enroll(org, 'next')).wireguardIp).toBe(`${range}.3`);
    const kept = await rows('SELECT host(wireguard_ip) AS ip, status FROM nodes WHERE id = $1', [
      removed.nodeId,
    ]);
    expect(kept).toEqual([{ ip: `${range}.2`, status: 'removed' }]);
  });

  // A node enrolled before the mesh has neither key nor address: its next Hello gives it both.
  it('gives a node enrolled before the mesh its key and address in its Hello, and a new key', async () => {
    if (!app) throw new Error('application did not start');
    const old = await enroll(first, 'before-mesh');
    await rows('UPDATE nodes SET wireguard_ip = NULL, wireguard_public_key = NULL WHERE id = $1', [
      old.nodeId,
    ]);
    const membership = app.get(WireGuardMembership);
    const identity = { organizationId: first, nodeId: old.nodeId, serial: '0a' };
    const key = randomBytes(32).toString('base64');
    await membership.hello(identity, key);
    const [node] = await rows(
      'SELECT host(wireguard_ip) AS ip, wireguard_public_key AS key FROM nodes WHERE id = $1',
      [old.nodeId],
    );
    expect(node).toEqual({ ip: old.wireguardIp, key });
    const next = randomBytes(32).toString('base64');
    await membership.hello(identity, next);
    const audited = await rows(
      'SELECT action, metadata, created_at FROM audit_events WHERE target_id = $1 AND action LIKE $2',
      [old.nodeId, 'fleet.node.wireguard_%'],
    );
    // Events of one Hello can share a timestamp, so the rows are compared as a set.
    expect(audited.map(({ action, metadata }) => ({ action, metadata }))).toEqual(
      expect.arrayContaining([
        { action: 'fleet.node.wireguard_key_changed', metadata: { from: null, to: key } },
        { action: 'fleet.node.wireguard_address_assigned', metadata: { address: old.wireguardIp } },
        { action: 'fleet.node.wireguard_key_changed', metadata: { from: key, to: next } },
      ]),
    );
    expect(audited).toHaveLength(3);
    // The second Hello's change is never dated before the first one's.
    const changedAt = (from: string | null) =>
      audited.find(
        (row) =>
          row['action'] === 'fleet.node.wireguard_key_changed' &&
          (row['metadata'] as { from: string | null }).from === from,
      )?.['created_at'] as Date;
    expect(changedAt(key).getTime()).toBeGreaterThanOrEqual(changedAt(null).getTime());
  });

  // ADR 0033: every server of a mesh gets its set; a change queues the organization's run.
  it('sends every server of a mesh its peer set, versioned, and queues a run on each change', async () => {
    if (!app) throw new Error('application did not start');
    const mesh = '0192f0c0-0000-7000-8000-00000000e033';
    await db.createOrganization(mesh);
    const one = await enroll(mesh, 'mesh-one');
    const two = await enroll(mesh, 'mesh-two');
    // Each enrollment queued the organization's run, in its own transaction.
    const queued = await rows(
      "SELECT count(*)::int AS runs FROM shipkeep_jobs.job WHERE name = 'mesh-peers' AND data->>'organizationId' = $1",
      [mesh],
    );
    expect(queued[0]?.['runs']).toBeGreaterThan(0);

    const peers = app.get(MeshPeers);
    // Versions follow the clock, in milliseconds.
    const at = new Date();
    const v = BigInt(at.getTime());
    expect(await peers.sync(mesh, 0n, at)).toBe(v);
    const store = app.get<AgentActionStore>(AGENT_ACTION_STORE);
    const unit = app.get(PrismaUnitOfWork);
    const setOf = async (nodeId: string, key: string) => {
      const action = await unit.runTenant(mesh, () => store.findByKey(mesh, nodeId, key));
      if (!action) throw new Error(`no action ${key}`);
      const request = fromBinary(ActionRequestSchema, action.payload);
      if (request.action.case !== 'configurePeers') throw new Error('not a peer set');
      return request.action.value;
    };
    const first = await setOf(one.nodeId, `wg:${String(v)}:${one.nodeId}`);
    expect(first.version).toBe(v);
    expect(first.localAddress).toBe(`${one.wireguardIp}/24`);
    // Its agent reported 0.1.0, which takes the container pool (ADR 0034): each peer's block too.
    expect(first.containerPool).toBe('10.216.0.0/13');
    expect(first.peers.map((peer) => [peer.nodeId, peer.allowedIps])).toEqual([
      [two.nodeId, [`${two.wireguardIp}/32`, containerBlockOf('10.216.0.0/13', two.wireguardIp)]],
    ]);
    // A server that holds a higher version, after a restore, queues a run in its Hello's
    // transaction, and the run continues above it.
    await rows("DELETE FROM shipkeep_jobs.job WHERE name = $1 AND data->>'organizationId' = $2", [
      'mesh-peers',
      mesh,
    ]);
    await peers.hello({ organizationId: mesh, nodeId: two.nodeId, serial: '0a' }, v + 41n, at);
    expect(
      await rows(
        "SELECT count(*)::int AS runs FROM shipkeep_jobs.job WHERE name = 'mesh-peers' AND data->>'organizationId' = $1",
        [mesh],
      ),
    ).toEqual([{ runs: 1 }]);
    expect(
      await rows(
        "SELECT action, metadata FROM audit_events WHERE target_id = $1 AND action LIKE 'fleet.node.peer_list_version_%' ORDER BY action",
        [two.nodeId],
      ),
    ).toEqual([
      {
        action: 'fleet.node.peer_list_version_ahead',
        metadata: { version: String(v + 41n), current: String(v) },
      },
      {
        action: 'fleet.node.peer_list_version_changed',
        metadata: { from: '0', to: String(v + 41n) },
      },
    ]);
    expect(await peers.sync(mesh, 0n, at)).toBe(v + 42n);
    const above = String(v + 42n);
    expect((await setOf(one.nodeId, `wg:${above}:${one.nodeId}`)).version).toBe(v + 42n);
    expect((await setOf(two.nodeId, `wg:${above}:${two.nodeId}`)).peers).toHaveLength(1);
    expect(
      await rows(
        'SELECT version::text AS version FROM wireguard_meshes WHERE organization_id = $1',
        [mesh],
      ),
    ).toEqual([{ version: above }]);
    // A restore from a snapshot taken before: the next change still issues a version above.
    await db.admin.query('UPDATE wireguard_meshes SET version = 2 WHERE organization_id = $1', [
      mesh,
    ]);
    const later = new Date(at.getTime() + 60_000);
    expect(await peers.sync(mesh, 0n, later)).toBe(BigInt(later.getTime()));
  });

  // ADR 0033: a run reads the mesh's servers only once a change that took the lock has committed.
  it('makes a run wait for a change that holds the mesh lock, and read it', async () => {
    if (!app) throw new Error('application did not start');
    const mesh = '0192f0c0-0000-7000-8000-00000000e133';
    await db.createOrganization(mesh);
    await enroll(mesh, 'lock-one');
    const peers = app.get(MeshPeers);
    const meshes = app.get<MeshStore>(MESH_STORE);
    const unit = app.get(PrismaUnitOfWork);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked: () => void = () => undefined;
    const taken = new Promise<void>((resolve) => (locked = resolve));
    // A change that takes the lock, then waits before it commits.
    const change = unit.runTenant(mesh, async () => {
      await meshes.lock(mesh);
      locked();
      await held;
    });
    await taken;
    let done = false;
    const run = peers.sync(mesh).then((version) => {
      done = true;
      return version;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(done).toBe(false);
    release();
    await change;
    expect(await run).toBeGreaterThan(0n);
  });

  // #604: once every server applied a set without a removed node, its address goes to a new one.
  it("gives a removed node's address again once every server acknowledged its removal", async () => {
    if (!app) throw new Error('application did not start');
    const org = '0192f0c0-0000-7000-8000-00000000f033';
    await db.createOrganization(org);
    const one = await enroll(org, 'stays-one');
    const two = await enroll(org, 'stays-two');
    const gone = await enroll(org, 'leaves');
    const unit = app.get(PrismaUnitOfWork);
    const nodes = app.get<NodeStore>(NODE_STORE);
    const remove = (nodeId: string) =>
      unit.runTenant(org, () => nodes.remove(org, nodeId, new Date()));
    const addressOf = async (nodeId: string) =>
      (await rows('SELECT host(wireguard_ip) AS ip FROM nodes WHERE id = $1', [nodeId]))[0]?.['ip'];
    const peers = app.get(MeshPeers);
    await remove(gone.nodeId);
    const first = await peers.sync(org);
    // A server enrolled now cannot take it, and, holding no set yet, holds it back too.
    const late = await enroll(org, 'late');
    expect(late.wireguardIp).not.toBe(gone.wireguardIp);
    for (const server of [one, two])
      await peers.observe({ organizationId: org, nodeId: server.nodeId, serial: '0a' }, first);
    expect(await addressOf(gone.nodeId)).toBe(gone.wireguardIp);
    // A version this control plane never sent, as a server restored from before a restore would
    // hold, frees nothing, even once the next run has issued versions above it.
    const never = first + 1n;
    await peers.observe({ organizationId: org, nodeId: two.nodeId, serial: '0a' }, never);
    // Once that server leaves too, every server left holds a set without the first one.
    await remove(late.nodeId);
    const second = await peers.sync(org);
    expect(second).toBeGreaterThan(never);
    expect(await addressOf(gone.nodeId)).toBe(gone.wireguardIp);
    // The set this control plane sent: the address is free.
    await peers.observe({ organizationId: org, nodeId: two.nodeId, serial: '0a' }, second);
    expect(await addressOf(gone.nodeId)).toBeNull();
    expect(await addressOf(late.nodeId)).toBe(late.wireguardIp);
    expect((await enroll(org, 'takes-it')).wireguardIp).toBe(gone.wireguardIp);
    expect(
      await rows(
        "SELECT metadata FROM audit_events WHERE target_id = $1 AND action = 'fleet.node.wireguard_address_released'",
        [gone.nodeId],
      ),
    ).toEqual([{ metadata: { address: gone.wireguardIp } }]);
  });

  // ADR 0033: a server behind a NAT is reached where a public server heard it from.
  it('records where a public server heard a server behind a NAT from, and sends it on', async () => {
    if (!app) throw new Error('application did not start');
    const org = '0192f0c0-0000-7000-8000-00000000a233';
    await db.createOrganization(org);
    const open = await enroll(org, 'public-one');
    const behind = await enroll(org, 'behind-nat');
    const unit = app.get(PrismaUnitOfWork);
    const nodes = app.get<NodeStore>(NODE_STORE);
    await unit.runTenant(org, () => nodes.setPublicAddresses(org, open.nodeId, [], ['11.34.1.10']));
    const behindKey = (
      await rows('SELECT wireguard_public_key AS key FROM nodes WHERE id = $1', [behind.nodeId])
    ).at(0)?.['key'];
    const peers = app.get(MeshPeers);
    await peers.discover({ organizationId: org, nodeId: open.nodeId, serial: '0a' }, [
      create(WireGuardPeerSeenSchema, {
        publicKey: String(behindKey),
        endpoint: '11.34.2.20:40123',
        lastHandshake: timestampFromDate(new Date()),
      }),
    ]);
    expect(
      await rows('SELECT wireguard_seen_endpoint AS endpoint FROM nodes WHERE id = $1', [
        behind.nodeId,
      ]),
    ).toEqual([{ endpoint: '11.34.2.20:40123' }]);
    expect(
      await rows(
        "SELECT actor_id, metadata FROM audit_events WHERE target_id = $1 AND action = 'fleet.node.wireguard_endpoint_seen'",
        [behind.nodeId],
      ),
    ).toEqual([{ actor_id: open.nodeId, metadata: { endpoint: '11.34.2.20:40123' } }]);
    const version = await peers.sync(org);
    const actions = app.get<AgentActionStore>(AGENT_ACTION_STORE);
    const action = await unit.runTenant(org, () =>
      actions.findByKey(org, open.nodeId, `wg:${version.toString()}:${open.nodeId}`),
    );
    if (!action) throw new Error('no peer set');
    const request = fromBinary(ActionRequestSchema, action.payload);
    if (request.action.case !== 'configurePeers') throw new Error('not a peer set');
    expect(request.action.value.peers.map((peer) => peer.endpoint)).toEqual(['11.34.2.20:40123']);
  });

  // ADR 0034: what each server says of its private network, from its Hello and its state reports.
  it('records what a server says of its private network, audits each change once, and holds text only', async () => {
    if (!app) throw new Error('application did not start');
    const node = await enroll(second, 'private-network');
    const identity = { organizationId: second, nodeId: node.nodeId, serial: '0a' };
    const reports = app.get(PrivateNetworkReports);
    const reason = "the private network's firewall is not set";
    await reports.record(identity, 0n, reason);
    await reports.record(identity, 0n, reason);
    const version = BigInt(Date.now());
    await reports.record(identity, version, '');
    expect(
      await rows(
        'SELECT private_network_version::text AS version, private_network_unready AS unready FROM nodes WHERE id = $1',
        [node.nodeId],
      ),
    ).toEqual([{ version: String(version), unready: '' }]);
    expect(
      await rows(
        "SELECT metadata FROM audit_events WHERE target_id = $1 AND action = 'fleet.node.private_network_reported' ORDER BY created_at",
        [node.nodeId],
      ),
    ).toEqual([
      {
        metadata: { from: { version: '0', unready: null }, to: { version: '0', unready: reason } },
      },
      {
        metadata: {
          from: { version: '0', unready: reason },
          to: { version: String(version), unready: '' },
        },
      },
    ]);
    // The database holds printable text only, and no negative version, whatever writes there.
    await expect(
      rows("UPDATE nodes SET private_network_unready = E'one\\ntwo' WHERE id = $1", [node.nodeId]),
    ).rejects.toThrow(/nodes_private_network_unready_check/);
    await expect(
      rows('UPDATE nodes SET private_network_version = -1 WHERE id = $1', [node.nodeId]),
    ).rejects.toThrow(/nodes_private_network_version_check/);
  });

  // ADR 0037: the range of an organization's first server suits its networks, even unique.
  it("gives an organization the lowest free range apart from its first server's networks", async () => {
    const lan = '0192f0c0-0000-7000-8000-00000000a533';
    const vpn = '0192f0c0-0000-7000-8000-00000000a633';
    await db.createOrganization(lan);
    await db.createOrganization(vpn);
    const taken = (
      await rows("SELECT host(network) || '/24' AS network FROM wireguard_ranges")
    ).map((row) => String(row['network']));
    const free = Array.from({ length: 256 }, (_, i) => `10.210.${String(i)}.0/24`).filter(
      (range) => !taken.includes(range),
    );
    const rangeOf = (address: string) => `${address.replace(/\.\d+$/, '')}.0/24`;
    // Every free range overlaps its server's 10.210.0.0/16: the lowest free one, and that server
    // keeps its mesh down (agent: TestRealServerReportsItsNetworksAndTheMeshTheyOverlapStaysDown).
    expect(rangeOf((await enroll(lan, 'lan-one', ['10.210.0.0/16'])).wireguardIp)).toBe(free[0]);
    // Its server's network holds the lowest free range: the next free one.
    const vpnOne = await enroll(vpn, 'vpn-one', [free[1] ?? '', '192.168.1.0/24']);
    expect(rangeOf(vpnOne.wireguardIp)).toBe(free[2]);
    expect(
      await rows(
        'SELECT per_organization FROM wireguard_ranges WHERE organization_id = ANY($1::uuid[])',
        [[lan, vpn]],
      ),
    ).toEqual([{ per_organization: false }, { per_organization: false }]);
  });

  it('refuses a unique range given twice, a second range, one not a /24, and an address not a host', async () => {
    const refused = async (sql: string, values: readonly unknown[], code: string) => {
      await expect(db.admin.query(sql, [...values])).rejects.toMatchObject({ code });
    };
    const insert = 'INSERT INTO wireguard_ranges (network, organization_id) VALUES ($1, $2)';
    const third = '0192f0c0-0000-7000-8000-00000000d033';
    const fourth = '0192f0c0-0000-7000-8000-00000000d133';
    await db.createOrganization(third);
    await db.createOrganization(fourth);
    const own = await enroll(third, 'own');
    const range = `${own.wireguardIp.replace(/\.1$/, '')}.0/24`;
    // The same range to another organization, by the exclusion constraint.
    await refused(insert, [range, fourth], '23P01');
    // A second range to one organization, by the primary key.
    await refused(insert, ['10.210.250.0/24', third], '23505');
    for (const network of ['10.210.0.0/23', '10.210.9.1/24', '10.210.9.0/25', 'fd00::/120'])
      await refused(insert, [network, fourth], '23514');
    await refused(
      "UPDATE nodes SET wireguard_ip = '10.210.0.0/24' WHERE id = $1",
      [own.nodeId],
      '23514',
    );
  });

  // With canonical /24 ranges, the only overlap is two equal ranges. The exclusion constraint
  // refuses any overlap of two unique ranges, for a later pool whose ranges are not all /24: this
  // proves it holds by itself, without the /24 check, in a transaction that is rolled back.
  it('refuses overlapping unique ranges by its exclusion constraint alone', async () => {
    await enroll(first, 'overlap-base');
    const later = '0192f0c0-0000-7000-8000-00000000d233';
    await db.createOrganization(later);
    await db.admin.query('BEGIN');
    try {
      await db.admin.query('ALTER TABLE wireguard_ranges DROP CONSTRAINT wireguard_ranges_ipv4_24');
      await expect(
        db.admin.query('INSERT INTO wireguard_ranges (network, organization_id) VALUES ($1, $2)', [
          '10.210.0.0/16',
          later,
        ]),
      ).rejects.toMatchObject({ code: '23P01', constraint: 'wireguard_ranges_no_overlap' });
    } finally {
      await db.admin.query('ROLLBACK');
    }
    const checks = await rows(
      "SELECT conname FROM pg_constraint WHERE conrelid = 'wireguard_ranges'::regclass AND contype = 'c'",
    );
    expect(checks.map((row) => row['conname'])).toContain('wireguard_ranges_ipv4_24');
  });

  // ADR 0037: a range given per organization repeats any other; unique ones stay apart.
  it('lets ranges given per organization repeat any range, and unique ones overlap no unique one', async () => {
    const given = await rows(
      "SELECT host(network) || '/24' AS network FROM wireguard_ranges WHERE organization_id = $1",
      [first],
    );
    const range = String(given[0]?.['network']);
    const insert =
      'INSERT INTO wireguard_ranges (network, organization_id, per_organization) VALUES ($1, $2, $3)';
    const organization = async (suffix: string) => {
      const id = `0192f0c0-0000-7000-8000-00000000${suffix}`;
      await db.createOrganization(id);
      return id;
    };
    // Two organizations repeat a unique range, and each other's.
    for (const suffix of ['d333', 'd433'])
      await db.admin.query(insert, [range, await organization(suffix), true]);
    // A unique range may sit on a range given per organization...
    const apart = '10.210.240.0/24';
    await db.admin.query(insert, [apart, await organization('d533'), true]);
    await db.admin.query(insert, [apart, await organization('d633'), false]);
    // ...never on a unique one.
    await expect(
      db.admin.query(insert, [range, await organization('d733'), false]),
    ).rejects.toMatchObject({ code: '23P01', constraint: 'wireguard_ranges_no_overlap' });
    expect(
      await rows(
        'SELECT per_organization, count(*)::int AS ranges FROM wireguard_ranges WHERE network = $1::inet GROUP BY per_organization ORDER BY per_organization',
        [range],
      ),
    ).toEqual([
      { per_organization: false, ranges: 1 },
      { per_organization: true, ranges: 2 },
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
