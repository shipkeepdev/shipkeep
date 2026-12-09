import { create, toBinary } from '@bufbuild/protobuf';
import type { DomainEvent } from '@shipkeep/domain';
import { ConfigurePrivateNetworkSchema } from '@shipkeep/proto-ts';
import { describe, expect, it } from 'vitest';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import {
  type HeldAddress,
  type HeldSubnet,
  privateNetworkSetFor,
  type SetNode,
  setMembers,
} from '../domain/private-network-set';

import type { ActionQueue, DeploymentTransaction, PrivateNetworkStore } from './ports';
import { configurePrivateNetwork, PrivateNetworkSets } from './private-network-sets';

const org = '0192f0c0-0000-7000-8000-0000000000aa';
const env = '0192f0c0-0000-7000-8000-000000000101';
const node = (n: number) => `0192f0c0-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
const NOW = new Date('2026-12-10T09:00:00Z');
const CLOCK = BigInt(NOW.getTime());
const POOL = '10.216.0.0/13';

class MemoryStore implements PrivateNetworkStore {
  readonly calls: string[] = [];
  version = 0n;
  digest: string | null = null;
  nodeRows: SetNode[] = [];
  subnetRows: HeldSubnet[] = [];
  addressRows: HeldAddress[] = [];
  waitingFor = new Set<string>();

  lock(organizationId: string): Promise<void> {
    this.calls.push(`lock ${organizationId}`);
    return Promise.resolve();
  }
  current(): Promise<{ version: bigint; digest: string | null }> {
    this.calls.push('current');
    return Promise.resolve({ version: this.version, digest: this.digest });
  }
  next(_o: string, above: bigint, floor: bigint, digest: string): Promise<bigint> {
    const candidates = [this.version + 1n, above + 1n, floor];
    this.version = candidates.reduce((a, b) => (a > b ? a : b));
    this.digest = digest;
    return Promise.resolve(this.version);
  }
  nodes(): Promise<SetNode[]> {
    return Promise.resolve(this.nodeRows);
  }
  subnets(): Promise<HeldSubnet[]> {
    return Promise.resolve(this.subnetRows);
  }
  addresses(): Promise<HeldAddress[]> {
    return Promise.resolve(this.addressRows);
  }
  waiting(_o: string, nodeId: string): Promise<boolean> {
    return Promise.resolve(this.waitingFor.has(nodeId));
  }
}

interface Queued {
  nodeId: string;
  idempotencyKey: string;
  version: bigint;
  environments: number;
  deadline: Date;
}

function harness(pool = POOL) {
  const store = new MemoryStore();
  store.nodeRows = [1, 2].map((n) => member(n));
  const queued: Queued[] = [];
  const actions: ActionQueue = {
    enqueue: (input) => {
      if (input.action.case !== 'configurePrivateNetwork') throw new Error('not a set');
      queued.push({
        nodeId: input.nodeId,
        idempotencyKey: input.idempotencyKey,
        version: input.action.value.version,
        environments: input.action.value.environments.length,
        deadline: input.deadline,
      });
      return Promise.resolve({ id: input.idempotencyKey, created: true });
    },
  };
  const transaction: DeploymentTransaction = {
    runTenant: (organizationId, work) => {
      store.calls.push(`tenant ${organizationId}`);
      return work();
    },
  };
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((event) => {
    published.push(event);
    return Promise.resolve();
  });
  return {
    store,
    queued,
    published,
    sets: new PrivateNetworkSets(store, transaction, actions, bus, pool),
  };
}

function member(n: number, change: Partial<SetNode> = {}): SetNode {
  return {
    id: node(n),
    role: 'worker',
    wireguardIp: `10.210.3.${String(n)}`,
    wireguardPublicKey: `${'k'.repeat(43)}=`,
    agentVersion: '0.1.0-beta.3',
    held: 0n,
    ...change,
  };
}

describe('a private network set run (ADR 0034)', () => {
  it('sends every server of the mesh its set at a version that follows the clock, then audits it', async () => {
    const { store, queued, published, sets } = harness();
    store.nodeRows.push(member(3, { agentVersion: '0.1.0-beta.2' }));
    store.subnetRows = [
      {
        nodeId: node(1),
        index: 0,
        environmentId: env,
        environmentName: 'prod',
        projectSlug: 'shop',
      },
    ];
    expect(await sets.sync(org, NOW)).toBe(CLOCK);
    expect(store.calls.slice(0, 2)).toEqual([`tenant ${org}`, `lock ${org}`]);
    expect(queued).toEqual([
      {
        nodeId: node(1),
        idempotencyKey: `pn:${CLOCK.toString()}:${node(1)}`,
        version: CLOCK,
        environments: 1,
        deadline: new Date(NOW.getTime() + 60 * 60_000),
      },
      {
        nodeId: node(2),
        idempotencyKey: `pn:${CLOCK.toString()}:${node(2)}`,
        version: CLOCK,
        environments: 0,
        deadline: new Date(NOW.getTime() + 60 * 60_000),
      },
    ]);
    expect(published.map((event) => [event.type, event.payload])).toEqual([
      ['private_network.sets_sent', { version: CLOCK.toString(), servers: 2 }],
    ]);
  });

  it('sends nothing when the sets are those last sent, and a new version once they change', async () => {
    const { store, queued, published, sets } = harness();
    const first = await sets.sync(org, NOW);
    expect(await sets.sync(org, new Date(NOW.getTime() + 1000))).toBe(first);
    expect(queued).toHaveLength(2);
    expect(published).toHaveLength(1);
    store.subnetRows = [
      {
        nodeId: node(2),
        index: 4,
        environmentId: env,
        environmentName: 'prod',
        projectSlug: 'shop',
      },
    ];
    const later = new Date(NOW.getTime() + 2000);
    expect(await sets.sync(org, later)).toBe(BigInt(later.getTime()));
    expect(queued).toHaveLength(4);
  });

  it('continues above a version a server of the mesh holds, after a restore, even with the same sets', async () => {
    const { store, queued, sets } = harness();
    await sets.sync(org, NOW);
    const restored = CLOCK + 5000n;
    store.nodeRows[1] = member(2, { held: restored });
    expect(await sets.sync(org, NOW)).toBe(restored + 1n);
    expect(queued.at(-1)?.version).toBe(restored + 1n);
  });

  it('ignores a version further ahead than the clock allows, and one of a server outside the mesh', async () => {
    const { store, sets } = harness();
    await sets.sync(org, NOW);
    store.nodeRows[0] = member(1, { held: CLOCK + 365n * 86_400_000n });
    store.nodeRows.push(member(4, { held: CLOCK + 9000n, agentVersion: '0.1.0-beta.2' }));
    expect(await sets.sync(org, NOW)).toBe(CLOCK);
  });

  it('spends no version while no server of the mesh takes a set', async () => {
    const { store, queued, published, sets } = harness();
    store.nodeRows = [
      member(1, { agentVersion: '0.1.0-beta.2' }),
      member(2, { wireguardIp: null }),
    ];
    expect(await sets.sync(org, NOW)).toBe(0n);
    expect(store.version).toBe(0n);
    expect(queued).toEqual([]);
    expect(published).toEqual([]);
  });

  it('sends nothing while the private network is off', async () => {
    const { store, queued, published, sets } = harness('');
    expect(await sets.sync(org, NOW)).toBe(0n);
    expect(store.version).toBe(0n);
    expect(queued).toEqual([]);
    expect(published).toEqual([]);
  });
});

describe("a server's Hello (ADR 0034)", () => {
  const identity = { organizationId: org, nodeId: node(1), serial: '0a' };

  it('gets the current set, at the version it holds too, under a key of its own', async () => {
    const { store, queued, sets } = harness();
    await sets.sync(org, NOW);
    queued.length = 0;
    store.calls.length = 0;
    const hello = new Date(NOW.getTime() + 5000);
    await sets.hello(identity, CLOCK, hello);
    // Under the organization's lock, before anything is read.
    expect(store.calls.slice(0, 3)).toEqual([`tenant ${org}`, `lock ${org}`, 'current']);
    await sets.hello(identity, 3n, hello);
    expect(queued.map((set) => [set.idempotencyKey, set.version])).toEqual([
      [`pn:${CLOCK.toString()}:${node(1)}:${String(hello.getTime())}`, CLOCK],
      [`pn:${CLOCK.toString()}:${node(1)}:${String(hello.getTime())}`, CLOCK],
    ]);
  });

  it('gets nothing while a set is on its way to it, before any set, or outside the mesh', async () => {
    const { store, queued, sets } = harness();
    await sets.hello(identity, 0n, NOW);
    expect(queued).toEqual([]);
    await sets.sync(org, NOW);
    queued.length = 0;
    store.waitingFor.add(node(1));
    await sets.hello(identity, 0n, NOW);
    await sets.hello({ organizationId: org, nodeId: node(9), serial: '0a' }, 0n, NOW);
    expect(queued).toEqual([]);
  });

  it('holding a version above the organization’s, queues a run above it through its event', async () => {
    const { queued, published, sets } = harness();
    await sets.sync(org, NOW);
    published.length = 0;
    queued.length = 0;
    await sets.hello(identity, CLOCK + 10n, NOW);
    expect(queued).toEqual([]);
    expect(published.map((event) => [event.type, event.target, event.payload])).toEqual([
      [
        'private_network.version_ahead',
        { type: 'node', id: node(1) },
        { version: (CLOCK + 10n).toString(), current: CLOCK.toString() },
      ],
    ]);
  });
});

describe('the sets the agent takes (ADR 0034)', () => {
  it("writes the sets of an organization for the agent's validation test (privnet)", async () => {
    const environments = ['prod', 'staging', 'preview-42'].map((name, index) => ({
      id: `0192f0c0-0000-7000-8000-00000000010${String(index)}`,
      name,
    }));
    const nodes = [1, 2, 3, 254].map((n) => member(n));
    const subnets: HeldSubnet[] = [];
    const addresses: HeldAddress[] = [];
    nodes.forEach((held, position) => {
      environments.forEach((environment, index) => {
        // Not every environment on every server, nor at the same index.
        if ((position + index) % 4 === 3) return;
        const subnet = (position * 7 + index * 13) % 64;
        subnets.push({
          nodeId: held.id,
          index: subnet,
          environmentId: environment.id,
          environmentName: environment.name,
          projectSlug: 'shop',
        });
        for (let host = 2; host < 2 + 3 * (index + 1); host++)
          addresses.push({
            nodeId: held.id,
            index: subnet,
            host,
            application: ['api', 'web', 'worker-1'][host % 3] ?? null,
            serving: host % 5 !== 0,
          });
      });
    });
    const members = setMembers(nodes);
    const lines = members.map((target) => {
      const set = privateNetworkSetFor(target, {
        version: CLOCK,
        pool: POOL,
        members,
        subnets,
        addresses,
      });
      const message = create(ConfigurePrivateNetworkSchema, configurePrivateNetwork(set));
      return `${target.address} ${Buffer.from(toBinary(ConfigurePrivateNetworkSchema, message)).toString('base64')}`;
    });
    expect(lines).toHaveLength(4);
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot(
      '../../../../../../agent/internal/privnet/testdata/control-plane-sets.txt',
    );
  });
});
