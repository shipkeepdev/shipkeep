import { describe, expect, it } from 'vitest';

import {
  freeableUpTo,
  type HeldAddress,
  type HeldSubnet,
  keepsNames,
  leavingRows,
  MAX_NAME_ADDRESSES,
  MAX_NAMES,
  privateNetworkSetFor,
  type SetMember,
  setMembers,
  type SetNode,
  zoneOf,
} from './private-network-set';

const POOL = '10.216.0.0/13';
// Host n of the organization's /24 holds block n of the pool: /21s 10.216.8.0, .16.0 and .24.0.
const A: SetMember = { id: 'a', address: '10.210.3.1' };
const B: SetMember = { id: 'b', address: '10.210.3.2' };
const C: SetMember = { id: 'c', address: '10.210.3.3' };
const PROD = '0190f5a8-7b1c-7e2d-8f3a-0123456789a1';
const STAGING = '0190f5a8-7b1c-7e2d-8f3a-0123456789a2';

function subnet(nodeId: string, index: number, environmentId = PROD): HeldSubnet {
  return {
    nodeId,
    index,
    environmentId,
    environmentName: environmentId === PROD ? 'prod' : 'staging',
    projectSlug: 'shop',
  };
}

function address(
  nodeId: string,
  index: number,
  host: number,
  application: string | null = 'api',
  serving = true,
): HeldAddress {
  return { nodeId, index, host, application, placed: true, serving };
}

function setOf(
  member: SetMember,
  subnets: HeldSubnet[],
  addresses: HeldAddress[] = [],
  members: SetMember[] = [A, B, C],
) {
  return privateNetworkSetFor(member, { version: 7n, pool: POOL, members, subnets, addresses });
}

describe('the private network set of a server (ADR 0034)', () => {
  it("names each environment it holds: its routed network, its /27 of the server's block and its zone", () => {
    const set = setOf(A, [subnet('a', 3, STAGING), subnet('a', 0)]);
    expect(set).toEqual({
      version: 7n,
      containerPool: POOL,
      block: '10.216.8.0/21',
      environments: [
        {
          network: 'sk-env-0190f5a87b1c7e2d8f3a0123456789a1-routed',
          index: 0,
          subnet: '10.216.8.0/27',
          zone: 'prod.shop.internal',
          remoteSubnets: [],
          names: [],
        },
        {
          network: 'sk-env-0190f5a87b1c7e2d8f3a0123456789a2-routed',
          index: 3,
          subnet: '10.216.8.96/27',
          zone: 'staging.shop.internal',
          remoteSubnets: [],
          names: [],
        },
      ],
    });
  });

  it("lists the same environment's subnets on the other servers, and no other environment's", () => {
    const set = setOf(A, [
      subnet('a', 0),
      subnet('c', 5),
      subnet('b', 2),
      subnet('b', 1, STAGING),
      subnet('a', 1, STAGING),
    ]);
    expect(set.environments.map((environment) => environment.remoteSubnets)).toEqual([
      ['10.216.16.64/27', '10.216.24.160/27'],
      ['10.216.16.32/27'],
    ]);
  });

  it('leaves out the subnets and addresses of a server that takes no set', () => {
    const set = setOf(
      A,
      [subnet('a', 0), subnet('b', 0), subnet('gone', 0)],
      [address('a', 0, 2), address('gone', 0, 2)],
      [A, B],
    );
    expect(set.environments[0]?.remoteSubnets).toEqual(['10.216.16.0/27']);
    expect(set.environments[0]?.names).toEqual([{ label: 'api', addresses: ['10.216.8.2'] }]);
  });

  it('names the running replicas of each application of the environment, on every server', () => {
    const set = setOf(
      B,
      [subnet('a', 0), subnet('b', 4), subnet('a', 1, STAGING)],
      [
        address('b', 4, 3, 'web'),
        address('a', 0, 2),
        address('b', 4, 2),
        address('a', 0, 3, 'api', false),
        address('a', 0, 4, null),
        address('a', 1, 2, 'api'),
      ],
    );
    expect(set.environments).toHaveLength(1);
    expect(set.environments[0]?.names).toEqual([
      { label: 'api', addresses: ['10.216.8.2', '10.216.16.130'] },
      { label: 'web', addresses: ['10.216.16.131'] },
    ]);
  });

  it('keeps an address of one environment out of another, whatever its application is called', () => {
    const set = setOf(A, [subnet('a', 0), subnet('a', 1, STAGING)], [address('a', 1, 2, 'api')]);
    expect(set.environments.map((environment) => environment.names)).toEqual([
      [],
      [{ label: 'api', addresses: ['10.216.8.34'] }],
    ]);
  });

  it('leaves out an environment whose zone the agent would refuse, and a label it would refuse', () => {
    const odd = { ...subnet('a', 1, STAGING), environmentName: 'Staging' };
    const set = setOf(A, [subnet('a', 0), odd], [address('a', 0, 2, '9lives')]);
    expect(set.environments.map((environment) => environment.zone)).toEqual(['prod.shop.internal']);
    expect(set.environments[0]?.names).toEqual([]);
  });

  it("keeps the agent's limits: the lowest addresses of a name, the first labels of an environment", () => {
    const subnets = [0, 1, 2].map((index) => subnet('a', index));
    // Three /27s of one environment cannot be on one server; the limits are what is under test.
    const many = subnets.flatMap((held) =>
      Array.from({ length: 29 }, (_, offset) => address('a', held.index, 2 + offset)),
    );
    const labels = Array.from({ length: MAX_NAMES + 1 }, (_, index) =>
      address('a', 0, 2 + (index % 29), `app${String(index).padStart(3, '0')}`),
    );
    const set = setOf(A, subnets.slice(0, 1), labels);
    const names = set.environments[0]?.names ?? [];
    expect(names).toHaveLength(MAX_NAMES);
    expect(names.at(0)?.label).toBe('app000');
    expect(names.at(-1)?.label).toBe('app255');
    const own = setOf(A, subnets.slice(0, 1), many).environments[0]?.names[0];
    expect(own.addresses).toHaveLength(29);
    const wide = privateNetworkSetFor(A, {
      version: 7n,
      pool: POOL,
      members: [A, B, C],
      subnets: [subnet('a', 0), subnet('b', 0), subnet('c', 0)],
      addresses: [
        ...Array.from({ length: 29 }, (_, offset) => address('c', 0, 2 + offset)),
        ...Array.from({ length: 29 }, (_, offset) => address('b', 0, 2 + offset)),
        ...Array.from({ length: 29 }, (_, offset) => address('a', 0, 2 + offset)),
      ],
    }).environments[0]?.names[0]?.addresses;
    expect(wide).toHaveLength(MAX_NAME_ADDRESSES);
    expect(wide.at(0)).toBe('10.216.8.2');
    expect(wide.at(-1)).toBe('10.216.24.7');
  });

  it('gives the same set whatever order the rows come in', () => {
    const subnets = [subnet('a', 0), subnet('b', 2), subnet('c', 1), subnet('a', 1, STAGING)];
    const addresses = [address('b', 2, 9), address('a', 0, 2), address('c', 1, 30, 'web')];
    expect(setOf(A, [...subnets].reverse(), [...addresses].reverse())).toEqual(
      setOf(A, subnets, addresses),
    );
  });
});

describe('the servers that take private network sets', () => {
  const node = (id: string, change: Partial<SetNode> = {}): SetNode => ({
    id,
    role: 'worker',
    wireguardIp: '10.210.3.1',
    wireguardPublicKey: 'k'.repeat(43) + '=',
    agentVersion: '0.1.0-beta.3',
    held: 0n,
    ...change,
  });

  it('are the servers of the mesh whose agent implements ADR 0034, by id', () => {
    expect(
      setMembers([
        node('d'),
        node('c', { agentVersion: '0.1.0-beta.2' }),
        node('b', { wireguardIp: null }),
        node('a', { wireguardPublicKey: null }),
        node('e', { role: 'control-plane-only' }),
        node('f', { agentVersion: 'dev' }),
        node('0'),
      ]).map((member) => member.id),
    ).toEqual(['0', 'd']);
  });
});

describe('the zone of an environment', () => {
  it('is <env>.<project>.internal, only from slugs the agent takes', () => {
    expect(zoneOf('prod', 'shop')).toBe('prod.shop.internal');
    expect(zoneOf('prod', 'Shop')).toBeUndefined();
    expect(zoneOf('a'.repeat(41), 'shop')).toBeUndefined();
    expect(zoneOf('prod.x', 'shop')).toBeUndefined();
    expect(zoneOf('prod\n', 'shop')).toBeUndefined();
  });
});

describe('what leaves the private network (ADR 0034)', () => {
  const stopped = (nodeId: string, index: number, host: number): HeldAddress => ({
    ...address(nodeId, index, host),
    placed: false,
    serving: false,
  });

  it('is the address of a replica no longer placed, and the /27 no placed replica holds', () => {
    expect(
      leavingRows({
        subnets: [subnet('a', 0), subnet('a', 1, STAGING), subnet('b', 0)],
        orphans: [],
        addresses: [address('a', 0, 2), stopped('a', 0, 3), stopped('a', 1, 2)],
        placed: [
          { nodeId: 'a', environmentId: PROD },
          { nodeId: 'b', environmentId: PROD },
        ],
      }),
    ).toEqual({
      subnets: [{ nodeId: 'a', index: 1 }],
      addresses: [
        { nodeId: 'a', index: 0, host: 3 },
        { nodeId: 'a', index: 1, host: 2 },
      ],
    });
  });

  it("is the /27 of a deleted environment, and an environment's /27 on a server it left", () => {
    expect(
      leavingRows({
        subnets: [subnet('a', 0), subnet('b', 0)],
        orphans: [{ nodeId: 'c', index: 9 }],
        addresses: [],
        placed: [{ nodeId: 'a', environmentId: PROD }],
      }).subnets,
    ).toEqual([
      { nodeId: 'c', index: 9 },
      { nodeId: 'b', index: 0 },
    ]);
  });

  it('never takes a /27 that holds the address of a placed replica', () => {
    expect(
      leavingRows({
        subnets: [subnet('a', 0)],
        orphans: [{ nodeId: 'a', index: 3 }],
        addresses: [address('a', 0, 2), address('a', 3, 2)],
        placed: [],
      }),
    ).toEqual({ subnets: [], addresses: [] });
  });

  it('is freed up to the lowest version a server taking sets holds and was sent', () => {
    const vouched = new Map([
      ['a', 9n],
      ['b', 7n],
      ['z', 1n],
    ]);
    expect(freeableUpTo([A, B], vouched, 10n)).toBe(7n);
    expect(freeableUpTo([A, B, C], vouched, 10n)).toBe(0n);
    expect(freeableUpTo([], vouched, 10n)).toBe(10n);
  });
});

describe('keepsNames (ADR 0034)', () => {
  it('keeps the names of a replica running or restarting, and of no other', () => {
    expect(keepsNames('running')).toBe(true);
    // Between two starts of a crash loop: the sets stay as they are.
    expect(keepsNames('restarting')).toBe(true);
    for (const state of ['created', 'paused', 'exited', 'dead', 'missing', undefined])
      expect(keepsNames(state)).toBe(false);
  });
});
