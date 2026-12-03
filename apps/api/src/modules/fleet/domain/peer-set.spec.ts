import { describe, expect, it } from 'vitest';

import type { NodeRecord } from './node';
import { meshEndpoint, meshMembers, peerSetFor, releasableAddresses } from './peer-set';

const key = (fill: number) => Buffer.alloc(32, fill).toString('base64');

function node(id: string, change: Partial<NodeRecord> = {}): NodeRecord {
  return {
    id,
    organizationId: '0192f0c0-0000-7000-8000-0000000000aa',
    name: id,
    status: 'ready',
    labels: {},
    facts: {},
    publicAddresses: [],
    leaseEpoch: 1,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    lastHeartbeatAt: null,
    wireguardIp: `10.210.0.${id.slice(-1)}`,
    wireguardPublicKey: key(Number(id.slice(-1))),
    ...change,
  };
}

const a = '0192f0c0-0000-7000-8000-000000000001';
const b = '0192f0c0-0000-7000-8000-000000000002';
const c = '0192f0c0-0000-7000-8000-000000000003';

describe('the peer sets of a mesh (ADR 0033)', () => {
  it('counts the servers with a key and an address, not the removed ones or a control plane', () => {
    const members = meshMembers([
      node(c),
      node(a),
      node(b, { status: 'removed' }),
      node('0192f0c0-0000-7000-8000-000000000004', { wireguardPublicKey: null }),
      node('0192f0c0-0000-7000-8000-000000000005', { wireguardIp: null }),
      node('0192f0c0-0000-7000-8000-000000000006', { facts: { role: 'control-plane-only' } }),
      node('0192f0c0-0000-7000-8000-000000000007', { facts: { role: 'control-plane' } }),
    ]);
    expect(members.map((member) => member.id)).toEqual([
      a,
      c,
      '0192f0c0-0000-7000-8000-000000000007',
    ]);
  });

  it('tells a server every other one, each with its address alone and its endpoint', () => {
    const members = meshMembers([
      node(a, { publicAddresses: ['203.0.113.10', '2001:db8::1'] }),
      node(b),
      node(c, { publicAddresses: ['2001:db8:0:1:1:1:1:1'] }),
    ]);
    const first = members.at(0);
    if (!first) throw new Error('no member');
    expect(peerSetFor(first, members, 7n)).toEqual({
      version: 7n,
      localAddress: '10.210.0.1/24',
      listenPort: 51820,
      peers: [
        {
          nodeId: b,
          publicKey: key(2),
          endpoint: '',
          allowedIps: ['10.210.0.2/32'],
          keepaliveSeconds: 25,
        },
        {
          nodeId: c,
          publicKey: key(3),
          endpoint: '[2001:db8:0:1:1:1:1:1]:51820',
          allowedIps: ['10.210.0.3/32'],
          keepaliveSeconds: 25,
        },
      ],
    });
  });

  // The agent refuses an endpoint that is not Go's canonical `netip.AddrPort` text: the public
  // addresses are stored in the same form (RFC 5952), and the endpoint adds brackets and the port.
  it("writes endpoints in the agent's canonical form", () => {
    const at = (address: string) =>
      meshEndpoint({ id: a, address: '10.210.0.1', publicKey: key(1), publicAddresses: [address] });
    expect(at('198.51.100.7')).toBe('198.51.100.7:51820');
    expect(at('2001:db8::1')).toBe('[2001:db8::1]:51820');
    expect(at('2001:db8:0:1:1:1:1:1')).toBe('[2001:db8:0:1:1:1:1:1]:51820');
    expect(
      meshEndpoint({ id: a, address: '10.210.0.1', publicKey: key(1), publicAddresses: [] }),
    ).toBe('');
  });

  // #604: a removed server's address waits until no server of the mesh can still send it traffic.
  it("frees a removed server's address once every member holds a set without it", () => {
    const gone = node(c, { status: 'removed', droppedVersion: 3n });
    const at = (va: bigint, vb: bigint) => [
      node(a, { peerListVersion: va }),
      node(b, { peerListVersion: vb }),
      gone,
    ];
    expect(releasableAddresses(at(3n, 5n), 5n)).toEqual([{ id: c, address: '10.210.0.3' }]);
    expect(releasableAddresses(at(2n, 5n), 5n)).toEqual([]);
    // A member that never applied a set, offline for example, holds it back.
    expect(releasableAddresses(at(0n, 9n), 9n)).toEqual([]);
    // A version above the control plane's was issued before a restore, for a set that may hold
    // the removed server: it holds the address back.
    expect(releasableAddresses(at(3n, 7n), 5n)).toEqual([]);
    // With no member left, nothing can use it.
    expect(releasableAddresses([gone], 5n)).toEqual([{ id: c, address: '10.210.0.3' }]);
    // Not yet left out of a set, or already free: nothing to release.
    expect(releasableAddresses([node(c, { status: 'removed', droppedVersion: null })], 5n)).toEqual(
      [],
    );
    expect(
      releasableAddresses(
        [node(c, { status: 'removed', droppedVersion: 3n, wireguardIp: null })],
        5n,
      ),
    ).toEqual([]);
  });
});
