import { ConflictError, type DomainEvent } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { NodeRecord } from '../domain/node';
import { DEFAULT_WIREGUARD_POOL, parseWireGuardPool } from '../domain/wireguard';

import { MemoryNodeStore, MemoryWireGuardStore, RecordingTransaction } from './fakes.spec-helpers';
import { WireGuardAddresses } from './wireguard-addresses';
import { WireGuardMembership } from './wireguard-membership';

const org = '0192f0c0-0000-7000-8000-0000000000aa';
const nodeId = '0192f0c0-0000-7000-8000-0000000000b1';
const identity = { organizationId: org, nodeId, serial: '0a' };
const key = (fill: number) => Buffer.alloc(32, fill).toString('base64');

function setup(node: Partial<NodeRecord> = {}) {
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((event) => {
    published.push(event);
    return Promise.resolve();
  });
  const nodes = new MemoryNodeStore();
  nodes.nodes.push({
    id: nodeId,
    organizationId: org,
    name: 'old-server',
    status: 'ready',
    labels: {},
    facts: {},
    publicAddresses: [],
    leaseEpoch: 1,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    lastHeartbeatAt: null,
    wireguardIp: null,
    wireguardPublicKey: null,
    ...node,
  });
  const pool = parseWireGuardPool(DEFAULT_WIREGUARD_POOL);
  if (!pool) throw new Error('no pool');
  const transaction = new RecordingTransaction();
  const addresses = new WireGuardAddresses(new MemoryWireGuardStore(nodes), pool, bus, 'unique');
  const membership = new WireGuardMembership(nodes, transaction, addresses, bus);
  return { nodes, published, membership };
}

// ADR 0033: a node enrolled before the mesh gives its key in its next Hello, on its own stream.
describe('WireGuardMembership', () => {
  it('gives a node enrolled before the mesh its key and its address, audited', async () => {
    const { nodes, published, membership } = setup();
    await membership.hello(identity, key(5));
    expect(nodes.nodes[0]).toMatchObject({ wireguardPublicKey: key(5), wireguardIp: '10.210.0.1' });
    expect(published.map((event) => [event.type, event.payload])).toEqual([
      ['fleet.wireguard_range.assigned', { network: '10.210.0.0/24' }],
      ['fleet.node.wireguard_key_changed', { from: null, to: key(5) }],
      ['fleet.node.wireguard_address_assigned', { address: '10.210.0.1' }],
    ]);
    expect(published.every((event) => event.actor.kind === 'node')).toBe(true);
  });

  // ADR 0037: when that node is its organization's first, its Hello's networks choose the range.
  it("gives the organization a range apart from the networks of the node's Hello", async () => {
    const { nodes, published, membership } = setup();
    await membership.hello(identity, key(5), ['10.210.0.0/23']);
    expect(nodes.nodes[0]).toMatchObject({ wireguardIp: '10.210.2.1' });
    expect(published[0]?.payload).toEqual({ network: '10.210.2.0/24' });
  });

  it('takes a new key on the same address, and nothing for the same key', async () => {
    const { nodes, published, membership } = setup({
      wireguardPublicKey: key(5),
      wireguardIp: '10.210.0.4',
    });
    await membership.hello(identity, key(5));
    expect(published).toEqual([]);
    await membership.hello(identity, key(6));
    expect(nodes.nodes[0]).toMatchObject({ wireguardPublicKey: key(6), wireguardIp: '10.210.0.4' });
    expect(published.map((event) => [event.type, event.payload])).toEqual([
      ['fleet.node.wireguard_key_changed', { from: key(5), to: key(6) }],
    ]);
  });

  it('ignores an empty or malformed key, and a removed node', async () => {
    for (const given of ['', 'not a key', `${key(5)}\n`, Buffer.alloc(31, 5).toString('base64')]) {
      const { nodes, published, membership } = setup();
      await membership.hello(identity, given);
      expect(published).toEqual([]);
      expect(nodes.nodes[0]?.wireguardPublicKey).toBeNull();
    }
    const { published, membership } = setup({ status: 'removed' });
    await membership.hello(identity, key(5));
    expect(published).toEqual([]);
  });

  it('records nothing when the key changed meanwhile', async () => {
    const { nodes, published, membership } = setup({
      wireguardPublicKey: key(5),
      wireguardIp: '10.210.0.4',
    });
    nodes.setWireGuard = () => Promise.resolve(false);
    await expect(membership.hello(identity, key(6))).rejects.toBeInstanceOf(ConflictError);
    expect(published).toEqual([]);
  });
});
