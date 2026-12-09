import { create } from '@bufbuild/protobuf';
import type { DomainEvent } from '@shipkeep/domain';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { type ActionRequest, StateReportSchema, WireGuardPeerSeenSchema } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { AgentActionRecord } from '../domain/agent-action';
import type { NodeRecord } from '../domain/node';

import type { AgentActions } from './agent-actions';
import { MemoryMeshStore, MemoryNodeStore, RecordingTransaction } from './fakes.spec-helpers';
import { MeshPeers } from './mesh-peers';
import type { AgentActionStore } from './ports';
import { StateReports } from './state-reports';

const org = '0192f0c0-0000-7000-8000-0000000000aa';
const id = (n: number) => `0192f0c0-0000-7000-8000-00000000000${String(n)}`;
const key = (fill: number) => Buffer.alloc(32, fill).toString('base64');
const now = new Date('2026-12-02T12:00:00Z');
/** The first version at `now`: versions follow the clock, in milliseconds. */
const T = BigInt(now.getTime());

interface Sent {
  nodeId: string;
  idempotencyKey: string;
  action: ActionRequest['action'];
  deadline: Date;
}

function setup() {
  const nodes = new MemoryNodeStore();
  const server = (n: number, change: Partial<NodeRecord> = {}) =>
    nodes.nodes.push({
      id: id(n),
      organizationId: org,
      name: `server-${String(n)}`,
      status: 'ready',
      labels: {},
      facts: {},
      publicAddresses: [],
      leaseEpoch: 1,
      createdAt: now,
      lastHeartbeatAt: null,
      wireguardIp: `10.210.0.${String(n)}`,
      wireguardPublicKey: key(n),
      peerListVersion: 0n,
      ...change,
    });
  server(1, { publicAddresses: ['198.51.100.1'] });
  server(2);
  server(3, { status: 'removed' });
  server(4, { facts: { role: 'control-plane-only' } });
  const meshes = new MemoryMeshStore();
  const sent: Sent[] = [];
  const actions = {
    enqueue: (input: Sent) => {
      sent.push(input);
      return Promise.resolve({ id: input.idempotencyKey, created: true });
    },
  } as unknown as AgentActions;
  const waiting: AgentActionRecord[] = [];
  const actionStore = {
    deliverable: () => Promise.resolve(waiting),
    sentPeerSet: (_organizationId: string, nodeId: string, version: bigint) =>
      Promise.resolve(
        sent.some(
          (s) =>
            s.nodeId === nodeId && s.idempotencyKey.startsWith(`wg:${String(version)}:${nodeId}`),
        ),
      ),
  } as unknown as AgentActionStore;
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((event) => {
    published.push(event);
    return Promise.resolve();
  });
  const reports = new StateReports();
  const peers = new MeshPeers(
    nodes,
    meshes,
    actionStore,
    new RecordingTransaction(),
    actions,
    bus,
    reports,
    '10.216.0.0/13',
  );
  return { nodes, meshes, sent, waiting, published, peers, reports };
}

const peerSet = (sent: Sent | undefined) => {
  if (sent?.action.case !== 'configurePeers') throw new Error('not a peer set');
  return sent.action.value;
};

describe('MeshPeers (ADR 0033)', () => {
  it('sends every server of the mesh its set at the next version, the others nothing', async () => {
    const { sent, published, peers } = setup();
    expect(await peers.sync(org, 0n, now)).toBe(T);
    expect(sent.map((s) => [s.nodeId, s.idempotencyKey])).toEqual([
      [id(1), `wg:${String(T)}:${id(1)}`],
      [id(2), `wg:${String(T)}:${id(2)}`],
    ]);
    const first = peerSet(sent[0]);
    expect(first.version).toBe(T);
    expect(first.localAddress).toBe('10.210.0.1/24');
    expect(first.listenPort).toBe(51820);
    // No agent here reported a release that takes the container pool (ADR 0034).
    expect(first.containerPool).toBe('');
    expect(
      first.peers.map((p) => [p.nodeId, p.endpoint, p.allowedIps, p.persistentKeepalive?.seconds]),
    ).toEqual([[id(2), '', ['10.210.0.2/32'], 25n]]);
    expect(peerSet(sent[1]).peers.map((p) => p.endpoint)).toEqual(['198.51.100.1:51820']);
    expect(sent[0]?.deadline.getTime()).toBe(now.getTime() + 60 * 60_000);
    expect(published.map((e) => [e.type, e.payload])).toEqual([
      ['fleet.wireguard_peers.sent', { version: String(T), servers: 2 }],
    ]);
  });

  // ADR 0034: the pool and each peer's block go to an agent that takes them, and to it alone.
  it("sends the container pool to an agent released after 0.1.0-beta.2, and its peers' blocks", async () => {
    const { nodes, sent, peers, meshes } = setup();
    const reports = (n: number, version: string) => {
      const node = nodes.nodes.find((candidate) => candidate.id === id(n));
      if (!node) throw new Error('no node');
      nodes.nodes[nodes.nodes.indexOf(node)] = { ...node, facts: { agent_version: version } };
    };
    reports(2, '0.1.0-beta.3');
    await peers.sync(org, 0n, now);
    const [older, newer] = [peerSet(sent[0]), peerSet(sent[1])];
    expect([older.containerPool, older.peers.map((p) => p.allowedIps)]).toEqual([
      '',
      [['10.210.0.2/32']],
    ]);
    expect([newer.containerPool, newer.peers.map((p) => p.allowedIps)]).toEqual([
      '10.216.0.0/13',
      [['10.210.0.1/32', '10.216.8.0/21']],
    ]);
    // Server 1's agent is upgraded: the Hello that records its version gets it the pool.
    sent.length = 0;
    meshes.versions.set(org, 4n);
    reports(1, '0.1.0');
    await peers.hello({ organizationId: org, nodeId: id(1), serial: '0a' }, 4n, now);
    const upgraded = peerSet(sent[0]);
    expect([sent[0]?.nodeId, upgraded.version, upgraded.containerPool]).toEqual([
      id(1),
      4n,
      '10.216.0.0/13',
    ]);
    expect(upgraded.peers.map((p) => p.allowedIps)).toEqual([['10.210.0.2/32', '10.216.16.0/21']]);
  });

  it('takes versions from the clock, so a restored control plane never issues one again', async () => {
    const { meshes, peers } = setup();
    // Two changes within the same millisecond still get distinct versions.
    expect(await peers.sync(org, 0n, now)).toBe(T);
    expect(await peers.sync(org, 0n, now)).toBe(T + 1n);
    // Restored from a snapshot taken at version 2: the next version is the time, above T + 1n.
    meshes.versions.set(org, 2n);
    const later = new Date(now.getTime() + 60_000);
    expect(await peers.sync(org, 0n, later)).toBe(BigInt(later.getTime()));
  });

  it('queues a run above a version a server holds, after a restore, then continues above it', async () => {
    const { meshes, sent, peers, nodes, published } = setup();
    meshes.versions.set(org, 2n);
    await peers.hello({ organizationId: org, nodeId: id(1), serial: '0a' }, T + 9n, now);
    // Nothing is sent from the Hello: its event queues a run, which the queue retries.
    expect(sent).toEqual([]);
    expect(nodes.nodes[0]?.peerListVersion).toBe(T + 9n);
    expect(published.map((e) => [e.type, e.payload])).toEqual([
      ['fleet.node.peer_list_version_changed', { from: '0', to: String(T + 9n) }],
      ['fleet.node.peer_list_version_ahead', { version: String(T + 9n), current: '2' }],
    ]);
    // The run reads the version the server holds and continues above it.
    expect(await peers.sync(org, 0n, now)).toBe(T + 10n);
    const next = String(T + 10n);
    expect(sent.map((s) => s.idempotencyKey)).toEqual([
      `wg:${next}:${id(1)}`,
      `wg:${next}:${id(2)}`,
    ]);
  });

  it('takes the mesh lock before a run reads the servers', async () => {
    const { meshes, peers } = setup();
    await peers.sync(org, 0n, now);
    expect(meshes.calls).toEqual([`lock ${org}`]);
  });

  it('takes the mesh lock before discovery reads or writes a server', async () => {
    const { meshes, nodes, peers } = setup();
    const list = nodes.list.bind(nodes);
    nodes.list = (organizationId, beforeId) => {
      meshes.calls.push('list');
      return list(organizationId, beforeId);
    };
    const report = create(WireGuardPeerSeenSchema, {
      publicKey: key(2),
      endpoint: '11.34.0.77:40123',
      lastHandshake: timestampFromDate(new Date(now.getTime() - 1000)),
    });
    await peers.discover({ organizationId: org, nodeId: id(1), serial: '0a' }, [report], now);
    expect(meshes.calls[0]).toBe(`lock ${org}`);
    expect(meshes.calls).toContain('list');
  });

  it('ignores a version further ahead than the clock allows, from a Hello or a state report', async () => {
    const { meshes, sent, peers, nodes, published, reports } = setup();
    peers.onModuleInit();
    const hostile = 9_223_372_036_854_775_806n;
    await peers.hello({ organizationId: org, nodeId: id(1), serial: '0a' }, hostile, now);
    await reports.deliver(
      { organizationId: org, nodeId: id(2), serial: '0a' },
      create(StateReportSchema, { peerListVersion: hostile }),
    );
    expect(nodes.nodes.slice(0, 2).map((node) => node.peerListVersion)).toEqual([0n, 0n]);
    expect(published).toEqual([]);
    expect(sent).toEqual([]);
    // A day ahead is still a version: the bound leaves room for a clock set back.
    const dayAhead = T + 24n * 3600_000n;
    await peers.observe({ organizationId: org, nodeId: id(2), serial: '0a' }, dayAhead, now);
    expect(nodes.nodes[1]?.peerListVersion).toBe(dayAhead);
    expect(await peers.sync(org, 0n, now)).toBe(dayAhead + 1n);
    expect(meshes.versions.get(org)).toBe(dayAhead + 1n);
  });

  it('audits a change of the version a server holds once, and a version ahead when it changes', async () => {
    const { meshes, peers, published } = setup();
    meshes.versions.set(org, 4n);
    const server = { organizationId: org, nodeId: id(2), serial: '0a' };
    await peers.observe(server, 4n, now);
    await peers.observe(server, 4n, now);
    expect(published.map((e) => [e.type, e.payload])).toEqual([
      ['fleet.node.peer_list_version_changed', { from: '0', to: '4' }],
    ]);
    published.length = 0;
    await peers.observe(server, 7n, now);
    await peers.observe(server, 7n, now);
    expect(published.map((e) => e.type)).toEqual([
      'fleet.node.peer_list_version_changed',
      'fleet.node.peer_list_version_ahead',
    ]);
  });

  it('sends a server the current set at every Hello, unless one is on its way', async () => {
    const { meshes, sent, waiting, peers } = setup();
    meshes.versions.set(org, 4n);
    await peers.hello({ organizationId: org, nodeId: id(2), serial: '0a' }, 1n, now);
    expect(sent.map((s) => [s.nodeId, s.idempotencyKey])).toEqual([
      [id(2), `wg:4:${id(2)}:${String(now.getTime())}`],
    ]);
    expect(peerSet(sent[0]).version).toBe(4n);
    waiting.push({ kind: 'configurePeers' } as AgentActionRecord);
    await peers.hello({ organizationId: org, nodeId: id(2), serial: '0a' }, 1n, now);
    expect(sent).toHaveLength(1);
  });

  it('sends the current set to a server that holds its version, which a restore can reissue', async () => {
    const { meshes, sent, peers } = setup();
    meshes.versions.set(org, 4n);
    const later = new Date(now.getTime() + 1000);
    await peers.hello({ organizationId: org, nodeId: id(1), serial: '0a' }, 4n, now);
    await peers.hello({ organizationId: org, nodeId: id(1), serial: '0a' }, 4n, later);
    expect(sent.map((s) => s.idempotencyKey)).toEqual([
      `wg:4:${id(1)}:${String(now.getTime())}`,
      `wg:4:${id(1)}:${String(later.getTime())}`,
    ]);
    expect(peerSet(sent[0]).version).toBe(4n);
    expect(meshes.versions.get(org)).toBe(4n);
  });

  it('sends nothing to a server that is not in the mesh, or before any set', async () => {
    const { meshes, sent, peers } = setup();
    await peers.hello({ organizationId: org, nodeId: id(1), serial: '0a' }, 0n, now);
    meshes.versions.set(org, 4n);
    await peers.hello({ organizationId: org, nodeId: id(4), serial: '0a' }, 0n, now);
    await peers.hello({ organizationId: org, nodeId: id(3), serial: '0a' }, 0n, now);
    expect(sent).toEqual([]);
    expect(meshes.versions.get(org)).toBe(4n);
  });

  it('records the version a state report gives', async () => {
    const { nodes, peers, reports } = setup();
    peers.onModuleInit();
    await reports.deliver(
      { organizationId: org, nodeId: id(2), serial: '0a' },
      create(StateReportSchema, { peerListVersion: 6n }),
    );
    expect(nodes.nodes[1]?.peerListVersion).toBe(6n);
  });

  // After a restore, a server can hold a version from before it: the restored control plane never
  // sent it, so it frees nothing, even once a run has issued versions above it.
  it('never frees an address on a version this control plane did not send', async () => {
    const { nodes, meshes, peers, published } = setup();
    meshes.versions.set(org, 5n);
    const gone = nodes.nodes.at(2);
    if (!gone) throw new Error('no removed server');
    nodes.nodes[2] = { ...gone, droppedVersion: 5n };
    const one = { organizationId: org, nodeId: id(1), serial: '0a' };
    const two = { organizationId: org, nodeId: id(2), serial: '0a' };
    await peers.observe(one, 9n, now);
    await peers.observe(two, 9n, now);
    expect(nodes.nodes[2]?.wireguardIp).toBe('10.210.0.3');
    // The run continues above 9: the servers' 9 is now below the current version.
    expect(await peers.sync(org, 0n, now)).toBe(T);
    expect(nodes.nodes[2]?.wireguardIp).toBe('10.210.0.3');
    // Once both hold the set this control plane sent, the address is free.
    await peers.observe(one, T, now);
    expect(nodes.nodes[2]?.wireguardIp).toBe('10.210.0.3');
    await peers.observe(two, T, now);
    expect(nodes.nodes[2]?.wireguardIp).toBeNull();
    expect(
      published.filter((e) => e.type === 'fleet.node.wireguard_address_released'),
    ).toHaveLength(1);
  });

  it("frees a removed server's address once every server applied a set without it", async () => {
    const { nodes, published, peers } = setup();
    await peers.sync(org, 0n, now);
    // Server 3, removed with its address, is left out from version T on.
    expect(nodes.nodes[2]).toMatchObject({ droppedVersion: T, wireguardIp: '10.210.0.3' });
    await peers.observe({ organizationId: org, nodeId: id(1), serial: '0a' }, T);
    expect(nodes.nodes[2]?.wireguardIp).toBe('10.210.0.3');
    // A version above the organization's was issued before a restore: it proves nothing.
    await peers.observe({ organizationId: org, nodeId: id(2), serial: '0a' }, T + 5n);
    expect(nodes.nodes[2]?.wireguardIp).toBe('10.210.0.3');
    await peers.observe({ organizationId: org, nodeId: id(2), serial: '0a' }, T);
    expect(nodes.nodes[2]).toMatchObject({ droppedVersion: null, wireguardIp: null });
    expect(
      published
        .filter((e) => e.type === 'fleet.node.wireguard_address_released')
        .map((e) => e.payload),
    ).toEqual([{ address: '10.210.0.3' }]);
    // The same report again writes and frees nothing.
    await peers.observe({ organizationId: org, nodeId: id(2), serial: '0a' }, T);
    expect(
      published.filter((e) => e.type === 'fleet.node.wireguard_address_released'),
    ).toHaveLength(1);
  });

  // ADR 0033: server 1 has a public address, servers 2 and 5 sit behind a NAT.
  it('records where a public server heard a server behind a NAT from, and sends it to the others', async () => {
    const { nodes, published, peers, sent } = setup();
    const second = nodes.nodes.find((node) => node.id === id(2));
    if (!second) throw new Error('no server 2');
    nodes.nodes.push({
      ...second,
      id: id(5),
      name: 'server-5',
      wireguardIp: '10.210.0.5',
      wireguardPublicKey: key(5),
    });
    const heard = (key2: string, endpoint: string, ago: number) =>
      create(WireGuardPeerSeenSchema, {
        publicKey: key2,
        endpoint,
        lastHandshake: timestampFromDate(new Date(now.getTime() - ago)),
      });
    const fromPublic = { organizationId: org, nodeId: id(1), serial: '0a' };
    const fromNat = { organizationId: org, nodeId: id(2), serial: '0a' };
    // A server behind a NAT is no reference: what it sees went through its own NAT, even of a
    // member that could take an endpoint.
    await peers.discover(fromNat, [heard(key(5), '11.34.0.5:40123', 1000)], now);
    // Refused: a private endpoint, a stale handshake, an unknown key, the observer itself.
    await peers.discover(
      fromPublic,
      [
        heard(key(2), '10.0.0.7:40123', 1000),
        heard(key(2), '11.34.0.7:40123', 10 * 60_000),
        heard(key(9), '11.34.0.7:40123', 1000),
        heard(key(1), '11.34.0.7:40123', 1000),
      ],
      now,
    );
    // A handshake time beyond what a date holds is no recent handshake.
    await peers.discover(
      fromPublic,
      [
        create(WireGuardPeerSeenSchema, {
          publicKey: key(2),
          endpoint: '11.34.0.7:40123',
          lastHandshake: { seconds: 9_223_372_036_854_775_807n, nanos: 0 },
        }),
      ],
      now,
    );
    expect(nodes.nodes.map((node) => node.seenEndpoint ?? null)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(published).toEqual([]);
    await peers.discover(fromPublic, [heard(key(2), '11.34.0.77:40123', 1000)], now);
    expect(nodes.nodes[1]?.seenEndpoint).toBe('11.34.0.77:40123');
    expect(published.map((event) => [event.type, event.actor.id, event.payload])).toEqual([
      ['fleet.node.wireguard_endpoint_seen', id(1), { endpoint: '11.34.0.77:40123' }],
    ]);
    // The same endpoint again changes nothing.
    await peers.discover(fromPublic, [heard(key(2), '11.34.0.77:40123', 1000)], now);
    expect(published).toHaveLength(1);
    // The next sets give it to the others.
    await peers.sync(org, 0n, now);
    expect(peerSet(sent[0]).peers.map((peer) => [peer.nodeId, peer.endpoint])).toEqual([
      [id(2), '11.34.0.77:40123'],
      [id(5), ''],
    ]);
  });
});
